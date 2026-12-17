// src/controllers/workspaceSessionController.ts
//
// Phase 6 — endpoint per-sesi untuk panel chat.
//   GET  /api/workspaces/:sessionId/files
//   GET  /api/workspaces/:sessionId/jobs
//   POST /api/workspaces/:sessionId/publish
//   POST /api/workspaces/:sessionId/save-to-project
import type { Request, Response } from "express";
import { Types } from "mongoose";
import { logger } from "../config/logger.js";
import { getUserId } from "../middleware/auth.js";
import { AppError } from "../middleware/error.js";
import { parseObjectIdParam } from "../utils/params.js";
import {
  ensureSessionOwned,
  getWorkspaceStatus,
} from "../services/workspace/lifecycle.js";
import { listFiles } from "../services/workspace/files.js";
import { publishWorkspaceFile } from "../services/workspace/publish.js";
import { saveToProject } from "../services/workspace/saveToProject.js";
import { WorkspaceJobModel } from "../models/WorkspaceJob.js";

function toOid(raw: string, field: string): Types.ObjectId {
  try {
    return new Types.ObjectId(parseObjectIdParam(raw));
  } catch {
    throw new AppError("WORKSPACE_ID_INVALID", 400, `${field} tidak valid.`);
  }
}

export async function getSessionWorkspaceFiles(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const sessionId = toOid(String(req.params.sessionId), "sessionId");
  await ensureSessionOwned(userId, sessionId);

  let status = await getWorkspaceStatus(userId, sessionId);
  let items: Array<{
    path: string;
    size: number;
    revision: string;
    mtime: string;
  }> = [];

  if (status.enabled && status.status === "active") {
    try {
      items = await listFiles(userId, sessionId);
    } catch (err) {
      // Bisa race dengan close. Kalau masih active, ini error sungguhan.
      status = await getWorkspaceStatus(userId, sessionId);
      if (status.status === "active") {
        logger.error({ err, sessionId }, "workspace file list gagal");
        throw new AppError(
          "WORKSPACE_FILES_UNAVAILABLE",
          503,
          "File workspace tidak dapat dibaca.",
        );
      }
    }
  }

  res.setHeader("Cache-Control", "no-store");
  res.json({ items, workspaceStatus: status });
}

export async function getSessionWorkspaceJobs(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const sessionId = toOid(String(req.params.sessionId), "sessionId");
  await ensureSessionOwned(userId, sessionId);

  // Phase 2 — sertakan riwayat terminal terbatas bersama job aktif agar
  // hasil workspace_check bertahan setelah refresh. `updatedAt: -1`
  // memilih terminal terbaru (startedAt/finishedAt paling akhir);
  // `queuedAt: -1` menjaga urutan job aktif sesuai waktu masuk.
  const docs = await WorkspaceJobModel.find({
    userId,
    sessionId,
    status: {
      $in: ["queued", "running", "cancelling", "succeeded", "failed", "cancelled", "expired"],
    },
  })
    .sort({ updatedAt: -1 })
    .limit(20)
    .lean();

  res.setHeader("Cache-Control", "no-store");
  res.json({
    items: docs.map((j) => ({
      id: String(j._id),
      status: j.status,
      profile: j.profile,
      sessionId: String(j.sessionId),
      workspaceId: String(j.workspaceId),
      turnId: j.turnId ?? null,
      runId: j.runId ?? null,
      queuedAt: j.queuedAt.toISOString(),
      startedAt: j.startedAt ? j.startedAt.toISOString() : null,
      finishedAt: j.finishedAt ? j.finishedAt.toISOString() : null,
      exitCode: j.exitCode ?? null,
      ok: j.ok ?? null,
      timedOut: j.timedOut,
      aborted: j.aborted,
      truncated: j.truncated,
      error: j.error ?? null,
    })),
  });
}

export async function postSessionPublish(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const sessionId = toOid(String(req.params.sessionId), "sessionId");
  await ensureSessionOwned(userId, sessionId);

  const body = (req.body ?? {}) as { paths?: unknown };
  if (!Array.isArray(body.paths) || body.paths.length === 0) {
    throw new AppError(
      "WORKSPACE_PUBLISH_EMPTY",
      400,
      "paths wajib diisi (array non-kosong).",
    );
  }

  const results: unknown[] = [];
  const errors: Array<{ path: string; code: string; message: string }> = [];

  for (const raw of body.paths.slice(0, 10)) {
    const item = (raw ?? {}) as {
      path?: unknown;
      name?: unknown;
      expectedRevision?: unknown;
      note?: unknown;
    };
    if (typeof item.path !== "string" || item.path.length === 0) {
      errors.push({
        path: "",
        code: "WORKSPACE_PUBLISH_PATH_INVALID",
        message: "path tidak valid.",
      });
      continue;
    }
    try {
      const r = await publishWorkspaceFile({
        userId,
        sessionId,
        path: item.path,
        ...(typeof item.name === "string" ? { name: item.name } : {}),
        ...(typeof item.expectedRevision === "string"
          ? { expectedRevision: item.expectedRevision }
          : {}),
        ...(typeof item.note === "string" ? { note: item.note } : {}),
      });
      results.push({
        fileId: r.fileId,
        name: r.name,
        version: r.version,
        size: r.size,
        reused: r.reused,
        sourcePath: item.path,
      });
    } catch (err) {
      const rawCode = (err as unknown as { code?: string }).code;
      const isErrno =
        typeof rawCode === "string" && /^E[A-Z0-9]+$/.test(rawCode);
      if (isErrno) {
        logger.error({ err, sessionId }, "workspace publish gagal");
      }
      errors.push({
        path: item.path,
        code: isErrno || !rawCode ? "WORKSPACE_PUBLISH_FAILED" : rawCode,
        message: isErrno
          ? "File workspace tidak dapat dibaca."
          : err instanceof Error
            ? err.message
            : String(err),
      });
    }
  }

  res.status(results.length > 0 ? 200 : 409).json({ results, errors });
}

export async function postSessionSaveToProject(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const sessionId = toOid(String(req.params.sessionId), "sessionId");
  await ensureSessionOwned(userId, sessionId);

  const body = (req.body ?? {}) as {
    fileId?: unknown;
    projectId?: unknown;
    name?: unknown;
  };

  if (typeof body.fileId !== "string" || body.fileId.length === 0) {
    throw new AppError("WORKSPACE_FILE_ID_REQUIRED", 400, "fileId wajib.");
  }
  if (typeof body.projectId !== "string" || body.projectId.length === 0) {
    throw new AppError(
      "WORKSPACE_PROJECT_ID_REQUIRED",
      400,
      "projectId wajib.",
    );
  }

  const r = await saveToProject({
    userId,
    sessionId,
    fileId: toOid(body.fileId, "fileId"),
    projectId: toOid(body.projectId, "projectId"),
    ...(typeof body.name === "string" ? { name: body.name } : {}),
  });

  res.json(r);
}
