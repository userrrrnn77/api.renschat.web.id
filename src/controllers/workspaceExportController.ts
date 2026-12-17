// src/controllers/workspaceExportController.ts
import type { Request, Response } from "express";
import { Types } from "mongoose";
import { getUserId } from "../middleware/auth.js";
import { parseObjectIdParam } from "../utils/params.js";
import { ensureSessionOwned } from "../services/workspace/lifecycle.js";
import { buildWorkspaceZip } from "../services/workspace/export.js";

export async function getWorkspaceExportZip(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const sessionId = new Types.ObjectId(
    parseObjectIdParam(String(req.params.sessionId)),
  );
  await ensureSessionOwned(userId, sessionId);

  const raw = req.query.ids;
  const idsParam =
    typeof raw === "string" ? raw : Array.isArray(raw) ? raw.join(",") : "";
  const fileIds = idsParam
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const { buffer, entryNames } = await buildWorkspaceZip({
    userId,
    sessionId,
    fileIds,
  });

  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Length", String(buffer.length));
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="workspace-${stamp}.zip"`,
  );
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Export-Entries", String(entryNames.length));
  res.status(200).end(buffer);
}
