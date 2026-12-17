// src/services/tools/workspacePublish.ts
//
// Phase 5 — tool AI untuk publish scratch → FileDoc + save to project +
// export ZIP.
import { z } from "zod";
import { Types } from "mongoose";
import { registerTool, errorResult, okResult } from "./registry.js";
import { publishWorkspaceFile } from "../workspace/publish.js";
import { saveToProject } from "../workspace/saveToProject.js";
import {
  WorkspaceFileConflictError,
  WorkspaceFileError,
  WorkspaceFileLimitError,
  WorkspaceFileNotFoundError,
  WorkspaceFilePathError,
} from "../workspace/files.js";
import { FileDocModel } from "../../models/FileDoc.js";
import { normalizeFileAppearance } from "../blocks/fileAppearance.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import type { Block } from "../blocks/schemas.js";

const MAX_EXPORT_FILES = 50;
const MAX_EXPORT_TOTAL_BYTES = 200 * 1024 * 1024;

function toolsEnabled(): boolean {
  const f = env as unknown as Record<string, unknown>;
  return Boolean(f.WORKSPACE_ENABLED) && f.WORKSPACE_TOOLS_ENABLED !== false;
}

function mapPublishError(err: unknown): { code: string; message: string } {
  if (err instanceof WorkspaceFileNotFoundError) {
    return { code: "WORKSPACE_FILE_NOT_FOUND", message: err.message };
  }
  if (err instanceof WorkspaceFileConflictError) {
    return { code: "WORKSPACE_FILE_CONFLICT", message: err.message };
  }
  if (err instanceof WorkspaceFileLimitError) {
    return { code: "WORKSPACE_FILE_LIMIT", message: err.message };
  }
  if (err instanceof WorkspaceFilePathError) {
    return { code: "WORKSPACE_FILE_PATH", message: err.message };
  }
  if (err instanceof WorkspaceFileError) {
    return { code: "WORKSPACE_FILE_ERROR", message: err.message };
  }
  if (err instanceof Error) {
    const codeRaw = (err as unknown as { code?: unknown }).code;
    const code =
      typeof codeRaw === "string" && codeRaw.length > 0
        ? codeRaw
        : "WORKSPACE_PUBLISH_FAILED";
    return { code, message: err.message };
  }
  return {
    code: "WORKSPACE_PUBLISH_FAILED",
    message: "Publish gagal.",
  };
}

const PublishSchema = z.object({
  paths: z
    .array(
      z.object({
        path: z.string().min(1).max(512),
        name: z.string().min(1).max(200).optional(),
        expectedRevision: z.string().min(1).max(64).optional(),
      }),
    )
    .min(1)
    .max(10),
  note: z.string().max(500).optional(),
  appearance: z.unknown().optional(),
});

registerTool({
  name: "workspace_publish",
  kind: "workspace",
  description:
    "Publikasikan file dari workspace scratch ke FileDoc permanen dan tampilkan kartu. " +
    "Setiap file menjadi versi baru (atau me-reuse artefak yang sama bila nama+bytes identik). " +
    "Kartu hanya muncul setelah penyimpanan berhasil. " +
    "Gunakan ini untuk output workspace; JANGAN pakai create_file untuk scratch.",
  schema: PublishSchema,
  maxResultChars: 8 * 1024,
  async run(rawArgs, ctx) {
    if (!toolsEnabled()) {
      return errorResult(
        "WORKSPACE_TOOLS_DISABLED",
        "Tool workspace dinonaktifkan di server ini.",
      );
    }
    if (ctx.abortSignal.aborted) {
      return errorResult("ABORTED", "Turn dibatalkan.");
    }
    const args = PublishSchema.parse(rawArgs);
    const appearance = normalizeFileAppearance(args.appearance);

    const blocks: Block[] = [];
    const results: Array<{
      fileId: string;
      name: string;
      version: number;
      size: number;
      reused: boolean;
      sourcePath: string;
    }> = [];
    const errors: Array<{ path: string; code: string; message: string }> = [];

    for (const item of args.paths) {
      if (ctx.abortSignal.aborted) {
        return errorResult("WORKSPACE_PUBLISH_ABORTED", "Turn dibatalkan.");
      }
      try {
        const r = await publishWorkspaceFile({
          userId: ctx.userId,
          sessionId: ctx.sessionId,
          path: item.path,
          ...(item.expectedRevision !== undefined
            ? { expectedRevision: item.expectedRevision }
            : {}),
          ...(item.name !== undefined ? { name: item.name } : {}),
          ...(appearance ? { appearance } : {}),
          ...(args.note !== undefined ? { note: args.note } : {}),
        });
        blocks.push(r.block);
        results.push({
          fileId: r.fileId,
          name: r.name,
          version: r.version,
          size: r.size,
          reused: r.reused,
          sourcePath: item.path,
        });
      } catch (err) {
        const mapped = mapPublishError(err);
        errors.push({
          path: item.path,
          code: mapped.code,
          message: mapped.message,
        });
      }
    }

    // Emit hanya yang benar-benar sukses disimpan (di atas).
    for (const block of blocks) {
      try {
        ctx.emitBlock(block);
      } catch (err) {
        logger.warn(
          { err, fileId: block.type === "file" ? block.fileId : undefined },
          "workspace_publish: emit gagal",
        );
      }
    }

    if (results.length === 0) {
      return errorResult(
        "WORKSPACE_PUBLISH_FAILED",
        "Semua file gagal dipublikasikan.",
        {
          errors,
          hint: "Write/test yang sudah berhasil tetap valid. Sampaikan ke user bahwa file belum dapat diunduh; jangan mengulang write/test.",
        },
      );
    }

    return okResult(
      {
        published: results.length,
        results,
        errors,
      },
      8 * 1024,
    );
  },
});

const SaveSchema = z.object({
  fileId: z.string().min(1).max(64),
  projectId: z.string().min(1).max(64),
  name: z.string().min(1).max(200).optional(),
});

registerTool({
  name: "workspace_save_to_project",
  kind: "workspace",
  description:
    "Simpan file output (FileDoc generated sesi ini) ke project milik user. " +
    "Bytes disalin sehingga artefak project independen dari TTL sesi/scratch. " +
    "Hanya untuk file yang sudah dipublikasikan via workspace_publish.",
  schema: SaveSchema,
  async run(rawArgs, ctx) {
    if (!toolsEnabled()) {
      return errorResult(
        "WORKSPACE_TOOLS_DISABLED",
        "Tool workspace dinonaktifkan di server ini.",
      );
    }
    const args = SaveSchema.parse(rawArgs);
    let fileId: Types.ObjectId;
    let projectId: Types.ObjectId;
    try {
      fileId = new Types.ObjectId(args.fileId);
      projectId = new Types.ObjectId(args.projectId);
    } catch {
      return errorResult(
        "WORKSPACE_SAVE_BAD_ID",
        "fileId atau projectId tidak valid.",
      );
    }
    try {
      const r = await saveToProject({
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        fileId,
        projectId,
        ...(args.name !== undefined ? { name: args.name } : {}),
      });
      return okResult({
        fileId: r.fileId,
        projectId: r.projectId,
        name: r.name,
        version: r.version,
        size: r.size,
        reused: r.reused,
      });
    } catch (err) {
      const mapped = mapPublishError(err);
      return errorResult(mapped.code, mapped.message);
    }
  },
});

const ExportSchema = z.object({
  fileIds: z.array(z.string().min(1).max(64)).min(1).max(MAX_EXPORT_FILES),
});

registerTool({
  name: "workspace_export_zip",
  kind: "workspace",
  description:
    "Buat link unduhan ZIP untuk file-file pilihan dari sesi ini. " +
    "Maksimum 50 file dan 200MB total. " +
    "Hanya file yang dipublikasikan di sesi ini yang bisa diekspor; tidak menambah ke Project.",
  schema: ExportSchema,
  async run(rawArgs, ctx) {
    if (!toolsEnabled()) {
      return errorResult(
        "WORKSPACE_TOOLS_DISABLED",
        "Tool workspace dinonaktifkan di server ini.",
      );
    }
    const args = ExportSchema.parse(rawArgs);

    const ids: Types.ObjectId[] = [];
    for (const id of args.fileIds) {
      try {
        ids.push(new Types.ObjectId(id));
      } catch {
        // skip
      }
    }
    if (ids.length === 0) {
      return errorResult("EXPORT_BAD_ID", "ID file tidak valid.");
    }

    const docs = await FileDocModel.find({
      _id: { $in: ids },
      userId: ctx.userId,
      sessionId: ctx.sessionId,
      status: "ready",
      expired: { $ne: true },
    })
      .select({ _id: 1, name: 1, size: 1 })
      .lean();

    if (docs.length !== ids.length) {
      return errorResult(
        "EXPORT_MISSING",
        "Beberapa file tidak ditemukan atau tidak dapat diakses.",
      );
    }

    const totalBytes = docs.reduce((sum, d) => sum + (d.size ?? 0), 0);
    if (totalBytes > MAX_EXPORT_TOTAL_BYTES) {
      return errorResult(
        "EXPORT_TOO_LARGE",
        `Total ukuran ${totalBytes} melebihi batas ${MAX_EXPORT_TOTAL_BYTES}.`,
      );
    }

    const csv = ids.map((id) => String(id)).join(",");
    return okResult({
      url: `/api/workspaces/${String(ctx.sessionId)}/export.zip?ids=${csv}`,
      fileCount: docs.length,
      totalBytes,
    });
  },
});
