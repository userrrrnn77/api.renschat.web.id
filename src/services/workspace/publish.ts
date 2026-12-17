// src/services/workspace/publish.ts
//
// Phase 5 — publish scratch file → FileDoc generated + FileBlock.
//
// Kontrak:
//   - Baca bytes dari scratch (workdir aktif) di bawah
//     `withWorkspaceLock(workspaceId)` yang sama dengan writeFile/patchFile.
//   - Idempoten berdasarkan (sessionId, name, sha256): bytes+name sama
//     → fileId sama (tidak bump version).
//   - Emit FileBlock hanya setelah saveGenerated sukses (R2 put + create).
//   - Name collision antar file beda bytes → bump version otomatis.
//   - Upload asli (origin=upload) tidak pernah tertimpa (saveGenerated
//     hanya menyentuh origin=generated).
import { Types } from "mongoose";
import { FileDocModel } from "../../models/FileDoc.js";
import { AppError } from "../../middleware/error.js";
import {
  saveGenerated,
  sha256Hex,
  guessMime,
  previewForMime,
} from "../tools/saveGenerated.js";
import type { FileAppearance } from "../blocks/fileAppearance.js";
import type { Block } from "../blocks/schemas.js";
import {
  getWorkdirFor,
  readFileIn,
  withWorkspaceLock,
  WorkspaceFileConflictError,
} from "./files.js";

export interface PublishOptions {
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  path: string;
  expectedRevision?: string;
  name?: string;
  appearance?: FileAppearance;
  note?: string;
}

export interface PublishResult {
  fileId: string;
  name: string;
  mime: string;
  size: number;
  version: number;
  preview: "code" | "text" | "image" | "pdf" | "none";
  revision: string;
  block: Block;
  reused: boolean;
}

function basenameOf(p: string): string {
  const parts = p.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] ?? p;
}

export async function publishWorkspaceFile(
  input: PublishOptions,
): Promise<PublishResult> {
  const name = (input.name?.trim() || basenameOf(input.path)).trim();
  if (!name) {
    throw new AppError(
      "WORKSPACE_PUBLISH_NAME_INVALID",
      400,
      "Nama file tidak valid.",
    );
  }
  if (/^[a-f0-9]{24}$/i.test(name)) {
    throw new AppError(
      "WORKSPACE_PUBLISH_NAME_INVALID",
      400,
      "Nama file tidak boleh berupa ID hex.",
    );
  }

  const { workspaceId, abs } = await getWorkdirFor(
    input.userId,
    input.sessionId,
  );

  return withWorkspaceLock(String(workspaceId), async () => {
    const file = await readFileIn(abs, input.path);
    if (
      input.expectedRevision !== undefined &&
      input.expectedRevision !== file.revision
    ) {
      throw new WorkspaceFileConflictError(
        `revision mismatch for ${input.path}: expected ${input.expectedRevision} got ${file.revision}`,
      );
    }

    const buf = Buffer.from(file.content, "utf-8");
    const sha256 = sha256Hex(buf);
    const mime = guessMime(name);
    const preview = previewForMime(mime, name);

    // Idempotency: (sessionId, name, sha256) identik → artefak sama.
    const existing = await FileDocModel.findOne({
      userId: input.userId,
      sessionId: input.sessionId,
      origin: "generated",
      name,
      sha256,
      status: "ready",
      expired: { $ne: true },
    })
      .sort({ version: -1 })
      .lean();

    if (existing) {
      const block: Block = {
        type: "file",
        fileId: String(existing._id),
        name: existing.name,
        mime: existing.mime,
        size: existing.size,
        version: existing.version,
        preview: previewForMime(existing.mime, existing.name),
        ...(input.appearance ? { appearance: input.appearance } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
      };
      return {
        fileId: String(existing._id),
        name: existing.name,
        mime: existing.mime,
        size: existing.size,
        version: existing.version,
        preview: previewForMime(existing.mime, existing.name),
        revision: file.revision,
        block,
        reused: true,
      };
    }

    const saved = await saveGenerated({
      userId: input.userId,
      sessionId: input.sessionId,
      name,
      mime,
      buf,
      ...(input.appearance ? { appearance: input.appearance } : {}),
    });

    const block: Block = {
      type: "file",
      fileId: String(saved._id),
      name: saved.name,
      mime: saved.mime,
      size: saved.size,
      version: saved.version,
      preview: previewForMime(saved.mime, saved.name),
      ...(input.appearance ? { appearance: input.appearance } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
    };

    return {
      fileId: String(saved._id),
      name: saved.name,
      mime: saved.mime,
      size: saved.size,
      version: saved.version,
      preview: previewForMime(saved.mime, saved.name),
      revision: file.revision,
      block,
      reused: false,
    };
  });
}
