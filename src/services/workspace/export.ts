// src/services/workspace/export.ts
//
// Phase 5 — ZIP export dari FileDoc sesi.
//
// Kontrak:
//   - Hanya file yang boleh diakses user pada sesi ini (userId+sessionId,
//     status ready, tidak expired).
//   - Batas: MAX_FILES (50), MAX_TOTAL_BYTES (200 MB), MAX_FILE_BYTES (100 MB).
//   - Nama entry unik & aman (strip path separator, karakter reserved
//     Windows, prefix `..`). Duplikat → ` (2)`, ` (3)`.
//   - Versi dipatok oleh fileId yang diminta (tiap FileDoc = satu versi).
//   - Tidak menyentuh Project.
import { Types } from "mongoose";
import JSZip from "jszip";
import { FileDocModel } from "../../models/FileDoc.js";
import { AppError } from "../../middleware/error.js";
import { getStorage } from "../../storage/index.js";

const MAX_FILES = 50;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const MAX_FILE_BYTES = 100 * 1024 * 1024;

export interface ZipExportResult {
  buffer: Buffer;
  entryNames: string[];
  totalBytes: number;
}

function safeEntryName(raw: string): string {
  const base = raw.replace(/\\/g, "/").split("/").pop() ?? "file";
  const cleaned = base
    .replace(/[\0\r\n]/g, "")
    .replace(/^\.+/, "")
    .replace(/[<>:"|?*]/g, "_")
    .trim();
  if (!cleaned) return "file";
  return cleaned.slice(0, 200);
}

function uniqueEntryName(base: string, used: Set<string>): string {
  if (!used.has(base)) return base;
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${stem} (${i})${ext}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

export async function buildWorkspaceZip(input: {
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  fileIds: string[];
}): Promise<ZipExportResult> {
  if (input.fileIds.length === 0) {
    throw new AppError("EXPORT_EMPTY", 400, "Tidak ada file dipilih.");
  }
  if (input.fileIds.length > MAX_FILES) {
    throw new AppError(
      "EXPORT_TOO_MANY",
      400,
      `Maksimum ${MAX_FILES} file per export.`,
    );
  }

  const ids: Types.ObjectId[] = [];
  for (const id of input.fileIds) {
    try {
      ids.push(new Types.ObjectId(id));
    } catch {
      // skip invalid
    }
  }
  if (ids.length === 0) {
    throw new AppError("EXPORT_EMPTY", 400, "ID file tidak valid.");
  }

  const docs = await FileDocModel.find({
    _id: { $in: ids },
    userId: input.userId,
    sessionId: input.sessionId,
    status: "ready",
    expired: { $ne: true },
    $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
  })
    .select({ _id: 1, name: 1, mime: 1, size: 1, storage: 1, version: 1 })
    .lean();

  if (docs.length === 0) {
    throw new AppError("EXPORT_EMPTY", 404, "Tidak ada file ditemukan.");
  }

  const byId = new Map(docs.map((d) => [String(d._id), d] as const));
  const ordered = ids
    .map((id) => byId.get(String(id)))
    .filter((d): d is NonNullable<typeof d> => d !== undefined);

  const totalBytes = ordered.reduce((sum, d) => sum + (d.size ?? 0), 0);
  if (totalBytes > MAX_TOTAL_BYTES) {
    throw new AppError(
      "EXPORT_TOO_LARGE",
      413,
      `Total ukuran (${totalBytes}) melebihi batas ${MAX_TOTAL_BYTES}.`,
    );
  }

  const storage = getStorage();
  const zip = new JSZip();
  const usedNames = new Set<string>();
  const entryNames: string[] = [];

  for (const doc of ordered) {
    if (doc.size > MAX_FILE_BYTES) {
      throw new AppError(
        "EXPORT_FILE_TOO_LARGE",
        413,
        `File ${doc.name} terlalu besar (${doc.size}).`,
      );
    }
    const raw = await storage.readBytes(doc.storage.key, MAX_FILE_BYTES + 1);
    if (raw.byteLength > MAX_FILE_BYTES) {
      throw new AppError(
        "EXPORT_FILE_TOO_LARGE",
        413,
        `File ${doc.name} melebihi batas.`,
      );
    }
    const entryName = uniqueEntryName(safeEntryName(doc.name), usedNames);
    usedNames.add(entryName);
    entryNames.push(entryName);
    zip.file(entryName, Buffer.from(raw));
  }

  const buffer = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });

  return {
    buffer: Buffer.from(buffer),
    entryNames,
    totalBytes,
  };
}
