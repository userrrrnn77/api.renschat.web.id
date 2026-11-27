import { FileDocModel } from "../../models/FileDoc.js";
import { getStorage } from "../../storage/index.js";
import { env } from "../../config/env.js";
import type { ToolContext } from "./registry.js";

export async function readSessionFile(id: string, ctx: ToolContext) {
  ctx.abortSignal.throwIfAborted();
  const file = await FileDocModel.findOne({
    _id: id,
    userId: ctx.userId,
    sessionId: ctx.sessionId,
    status: "ready",
    expired: { $ne: true },
    $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
  }).lean();
  if (!file)
    throw new Error("File belum tersedia atau sudah kedaluwarsa di sesi ini.");
  if (file.size <= 0 || file.size > env.MAX_UPLOAD_MB * 1024 * 1024)
    throw new Error("Ukuran file di luar batas pemrosesan.");
  const bytes = await getStorage().readBytes(file.storage.key, file.size);
  if (bytes.byteLength !== file.size)
    throw new Error("Pembacaan file belum lengkap.");
  ctx.abortSignal.throwIfAborted();
  return { file, bytes };
}
