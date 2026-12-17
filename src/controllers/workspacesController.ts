// src/controllers/workspacesController.ts
//
// Phase 1 — surface minimal untuk client:
//   GET  /api/workspaces/:sessionId/status    → status + alasan expired
//   POST /api/workspaces/:sessionId/close     → close (keep history)
//   POST /api/workspaces/:sessionId/discard   → discard (semantik UI beda,
//                                               tapi sama-sama close)
import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { Types } from "mongoose";
import { logger } from "../config/logger.js";
import { getUserId } from "../middleware/auth.js";
import { AppError } from "../middleware/error.js";
import { parseObjectIdParam as parseSessionId } from "../utils/params.js";
import {
  getWorkspaceStatus,
  closeWorkspace,
  ensureSessionOwned,
  WorkspaceCleanupError,
  WorkspaceDisabledError,
  WorkspaceForbiddenError,
  WorkspaceQuotaError,
  WorkspaceSessionNotFoundError,
  WorkspaceStopWorkError,
} from "../services/workspace/lifecycle.js";

type LifecycleStage = "status" | "close" | "discard";

/**
 * Pull a correlation id from the request so every internal failure can be
 * traced in server logs without exposing internals to the client. Prefers
 * `x-request-id` (upstream tracing) then any `req.id` set by a
 * request-id middleware, otherwise generates a fresh UUID.
 */
function getRequestId(req: Request): string {
  const fromHeader = req.headers["x-request-id"];
  if (typeof fromHeader === "string" && fromHeader.length > 0) {
    return fromHeader;
  }
  const fromReq = (req as unknown as { id?: unknown }).id;
  if (typeof fromReq === "string" && fromReq.length > 0) {
    return fromReq;
  }
  return randomUUID();
}

/**
 * Map a lifecycle error to a public `AppError`:
 *   - known lifecycle errors → fixed public codes (4xx)
 *   - existing `AppError` → passthrough (already safe)
 *   - cleanup failure       → 500 `WORKSPACE_CLEANUP_FAILED`
 *   - stop-work failure     → 500 `WORKSPACE_STOP_WORK_FAILED`
 *   - anything else         → 500 `WORKSPACE_INTERNAL_ERROR`
 * Server-side we log `{ stage, code, requestId, err }` for every
 * non-public failure. Clients get a generic safe message plus
 * `requestId` in `details`. We never echo `err.message` on internal
 * failures, and never map them to 400.
 */
function mapLifecycleError(
  err: unknown,
  ctx: { req: Request; stage: LifecycleStage },
): AppError {
  if (err instanceof WorkspaceDisabledError) {
    return new AppError("WORKSPACE_DISABLED", 404, err.message);
  }
  if (err instanceof WorkspaceSessionNotFoundError) {
    return AppError.notFound("Session not found");
  }
  if (err instanceof WorkspaceForbiddenError) {
    return AppError.forbidden("Session does not belong to user");
  }
  if (err instanceof WorkspaceQuotaError) {
    return new AppError("WORKSPACE_QUOTA", 429, err.message);
  }
  if (err instanceof AppError) {
    // Preserve public errors unchanged (they already carry safe messages
    // and possibly structured `details`).
    return err;
  }

  const requestId = getRequestId(ctx.req);
  const sessionId =
    typeof ctx.req.params?.sessionId === "string"
      ? ctx.req.params.sessionId
      : undefined;

  if (err instanceof WorkspaceCleanupError) {
    logger.error(
      { err, requestId, stage: ctx.stage, code: err.code, sessionId },
      "workspace cleanup failed",
    );
    return new AppError(
      "WORKSPACE_CLEANUP_FAILED",
      500,
      "Gagal membersihkan workspace. Coba lagi; sertakan requestId bila tetap gagal.",
      { requestId, stage: ctx.stage, code: err.code },
    );
  }
  if (err instanceof WorkspaceStopWorkError) {
    logger.error(
      { err, requestId, stage: ctx.stage, code: err.code, sessionId },
      "workspace stop work failed",
    );
    return new AppError(
      "WORKSPACE_STOP_WORK_FAILED",
      500,
      "Gagal menghentikan pekerjaan workspace. Coba lagi; sertakan requestId bila tetap gagal.",
      { requestId, stage: ctx.stage, code: err.code },
    );
  }

  const rawCode = (err as unknown as { code?: unknown }).code;
  const code =
    typeof rawCode === "string" && rawCode.length > 0
      ? rawCode
      : "WORKSPACE_INTERNAL_ERROR";

  logger.error(
    { err, requestId, stage: ctx.stage, code, sessionId },
    "workspace lifecycle failed",
  );

  return new AppError(
    "WORKSPACE_INTERNAL_ERROR",
    500,
    "Terjadi kesalahan internal saat memproses workspace. Sertakan requestId bila melapor.",
    { requestId, stage: ctx.stage },
  );
}

function sessionIdOf(req: Request): Types.ObjectId {
  // `parseObjectIdParam` memvalidasi tapi mengembalikan string;
  // lifecycle.* bertipe Types.ObjectId. `String(...)` membuat handler
  // aman bila suatu saat param di-type `string | string[]`.
  return new Types.ObjectId(parseSessionId(String(req.params.sessionId)));
}

export async function getWorkspaceStatusHandler(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const sessionId = sessionIdOf(req);
  try {
    const payload = await getWorkspaceStatus(userId, sessionId);
    res.setHeader("Cache-Control", "no-store");
    res.json(payload);
  } catch (err) {
    throw mapLifecycleError(err, { req, stage: "status" });
  }
}

export async function postWorkspaceClose(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const sessionId = sessionIdOf(req);
  try {
    await ensureSessionOwned(userId, sessionId);
    await closeWorkspace({
      sessionId,
      reason: "user_close",
      expectedUserId: userId,
    });
    res.status(204).end();
  } catch (err) {
    throw mapLifecycleError(err, { req, stage: "close" });
  }
}

export async function postWorkspaceDiscard(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const sessionId = sessionIdOf(req);
  try {
    await ensureSessionOwned(userId, sessionId);
    await closeWorkspace({
      sessionId,
      reason: "user_discard",
      expectedUserId: userId,
    });
    res.status(204).end();
  } catch (err) {
    throw mapLifecycleError(err, { req, stage: "discard" });
  }
}
