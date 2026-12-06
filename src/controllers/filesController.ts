// src/controllers/filesController.ts
import type { Request, Response } from "express";
import { z } from "zod";
import { Types, type HydratedDocument } from "mongoose";
import { fileTypeFromBuffer } from "file-type";
import { FileDocModel, type IFileDoc } from "../models/FileDoc.js";
import { SessionModel } from "../models/Session.js";
import { ProjectModel } from "../models/Project.js";
import { AppError } from "../middleware/error.js";
import { getUserId } from "../middleware/auth.js";
import { parseObjectIdParam as parseFileId } from "../utils/params.js";
import { getStorage, pickPrefix } from "../storage/index.js";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { enqueueIngestion } from "../services/ingest/index.js";
import {
  convertOfficeToPdf,
  isOfficePreviewMime,
} from "../services/office/pdfPreview.js";
import {
  commitReservation,
  createUploadReservation,
  releaseReservation,
  releaseReservedBytes,
  reserveQuota,
} from "../services/uploads/quota.js";
import {
  acquireFileBlob,
  digestObjectStream,
  releaseFileBlob,
} from "../services/uploads/dedup.js";
import { deleteFileDoc } from "../services/uploads/delete.js";

const PRESIGN_TTL_SEC = 600;
const MAGIC_BYTES_LEN = 4100;
const MAX_CONTENT_PREVIEW_BYTES = 200 * 1024;

const TEXT_EXTS = new Set([
  "txt",
  "md",
  "markdown",
  "csv",
  "json",
  "yaml",
  "yml",
  "html",
  "htm",
  "xml",
  "css",
  "js",
  "jsx",
  "ts",
  "tsx",
  "py",
  "rb",
  "go",
  "rs",
  "java",
  "kt",
  "swift",
  "c",
  "h",
  "cpp",
  "hpp",
  "cc",
  "sh",
  "sql",
  "log",
  "ini",
  "env",
  "toml",
]);

const TEXT_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-yaml",
  "application/yaml",
]);

const VIDEO_EXTS = new Set([
  "mp4",
  "m4v",
  "mov",
  "qt",
  "mkv",
  "webm",
  "avi",
  "wmv",
  "flv",
  "mpg",
  "mpeg",
  "mpe",
  "m2v",
  "mpv",
  "vob",
  "ogv",
  "3gp",
  "3g2",
  "mts",
  "m2ts",
  "mxf",
  "f4v",
  "asf",
  "y4m",
  "h264",
  "h265",
  "hevc",
]);

const ZIP_OFFICE_MIMES: Record<string, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  odp: "application/vnd.oasis.opendocument.presentation",
};

const RASTER_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/bmp",
  "image/avif",
  "image/tiff",
]);

function isTextish(mime: string, name: string): boolean {
  if (mime.startsWith("text/")) return true;
  if (TEXT_MIMES.has(mime)) return true;
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return TEXT_EXTS.has(ext);
}

function ext(name: string): string {
  return /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
}

function videoError(): AppError {
  return new AppError(
    "UNSUPPORTED_MIME",
    415,
    "Video uploads are not supported",
  );
}

function basicMimeCheck(name: string, mime: string): void {
  const suffix = ext(name);
  const type = mime.split(";")[0]?.trim().toLowerCase() ?? "";

  if (VIDEO_EXTS.has(suffix)) throw videoError();

  // .ts juga dipakai untuk MPEG transport stream. Putuskan saat complete.
  if (type.startsWith("video/") && suffix !== "ts") throw videoError();
}

const PROJECT_MEDIA_EXTS = new Set<string>([
  ...VIDEO_EXTS,
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "avif",
  "tif",
  "tiff",
  "svg",
  "ico",
  "heic",
  "heif",
  "raw",
  "psd",
  "ai",
  "eps",
]);

function projectMediaError(): AppError {
  return new AppError(
    "UNSUPPORTED_MIME",
    415,
    "Project files cannot be images or videos",
  );
}

function assertProjectSafeMime(name: string, mime: string): void {
  const suffix = ext(name);
  const type = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (PROJECT_MEDIA_EXTS.has(suffix)) throw projectMediaError();
  if (type.startsWith("image/") || type.startsWith("video/")) {
    throw projectMediaError();
  }
}

/**
 * Deteksi SVG-as-text (root `<svg>` atau `<?xml…?><svg`) pada sampel byte.
 * Mencegah false-positive dari dokumen teks biasa yang sekadar *menyebut*
 * SVG di dalam kontennya.
 */
function detectSvgInSample(sample: Uint8Array): boolean {
  try {
    const head = new TextDecoder("utf-8", { fatal: false })
      .decode(sample.slice(0, 8192))
      .trimStart();
    const lower = head.toLowerCase();
    if (lower.startsWith("<svg")) return true;
    if (lower.startsWith("<?xml")) {
      const idx = lower.indexOf("?>");
      if (idx >= 0) {
        const after = lower.slice(idx + 2).trimStart();
        if (after.startsWith("<svg")) return true;
      }
    }
  } catch {
    // ignore
  }
  return false;
}

function looksLikeText(bytes: Uint8Array, partial: boolean): boolean {
  // Izinkan tab, newline, carriage return, dan form feed.
  if (bytes.some((b) => b < 32 && ![9, 10, 12, 13].includes(b))) {
    return false;
  }

  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes, {
      stream: partial,
    });
    return true;
  } catch {
    return false;
  }
}

async function classifyUpload(bytes: Uint8Array, name: string, size: number) {
  const suffix = ext(name);
  const binary = { mime: "application/octet-stream", ingest: false };
  const text = looksLikeText(bytes, bytes.length < size);

  // Cek juga transport stream jika MIME browser kosong atau salah.
  for (const [offset, stride] of [
    [0, 188],
    [4, 192],
    [0, 204],
  ] as const) {
    if (
      bytes[offset] === 0x47 &&
      bytes[offset + stride] === 0x47 &&
      bytes[offset + 2 * stride] === 0x47 &&
      !text
    ) {
      throw videoError();
    }
  }

  let detected: Awaited<ReturnType<typeof fileTypeFromBuffer>>;
  try {
    detected = await fileTypeFromBuffer(bytes);
  } catch (err) {
    // Beberapa format butuh byte lebih banyak daripada sampel header.
    logger.debug({ err, name }, "upload signature could not be identified");
  }

  const mime = detected?.mime;
  if (mime?.startsWith("video/") || mime === "application/mxf") {
    throw videoError();
  }
  if (suffix === "ts" && !text) throw videoError();

  if (mime === "application/pdf" || (mime && RASTER_MIMES.has(mime))) {
    return { mime, ingest: true };
  }

  const zip =
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04;

  const officeMime = Object.hasOwn(ZIP_OFFICE_MIMES, suffix)
    ? ZIP_OFFICE_MIMES[suffix]
    : undefined;

  if (zip && officeMime) return { mime: officeMime, ingest: true };

  const ole = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1].every(
    (value, index) => bytes[index] === value,
  );

  if (ole && suffix === "xls") {
    return { mime: "application/vnd.ms-excel", ingest: true };
  }
  if (ole && suffix === "ppt") {
    return { mime: "application/vnd.ms-powerpoint", ingest: true };
  }

  if (
    text &&
    (!mime ||
      mime.startsWith("text/") ||
      isTextish(mime, "") ||
      mime === "application/rtf" ||
      mime === "image/svg+xml")
  ) {
    if (suffix === "json") return { mime: "application/json", ingest: true };
    if (suffix === "csv") return { mime: "text/csv", ingest: true };
    if (suffix === "md" || suffix === "markdown") {
      return { mime: "text/markdown", ingest: true };
    }
    return { mime: "text/plain", ingest: true };
  }

  return binary;
}

/** Media generated yang sudah lewat expiresAt atau sudah di-flush (§6.4). */
function assertNotExpired(doc: { expired?: boolean; expiresAt?: Date }): void {
  if (doc.expired === true) {
    throw new AppError("ASSET_EXPIRED", 410, "Media sudah kedaluwarsa");
  }
  if (doc.expiresAt !== undefined && doc.expiresAt.getTime() <= Date.now()) {
    throw new AppError("ASSET_EXPIRED", 410, "Media sudah kedaluwarsa");
  }
}

const PresignBody = z
  .object({
    sessionId: z
      .string()
      .refine((v) => Types.ObjectId.isValid(v), {
        message: "Invalid sessionId",
      })
      .optional(),
    projectId: z
      .string()
      .refine((v) => Types.ObjectId.isValid(v), {
        message: "Invalid projectId",
      })
      .optional(),
    name: z.string().min(1).max(200).trim(),
    mime: z.string().min(1).max(120).trim(),
    size: z.number().int().positive(),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/i)
      .optional(),
  })
  .refine(
    (v) => (v.sessionId ? 1 : 0) + (v.projectId ? 1 : 0) === 1,
    { message: "Provide exactly one of sessionId or projectId" },
  );

export async function presignUpload(
  req: Request,
  res: Response,
): Promise<void> {
  const body = PresignBody.parse(req.body);
  const userId = getUserId(res);

  let sessionId: Types.ObjectId | undefined;
  let projectId: Types.ObjectId | undefined;

  if (body.sessionId) {
    const session = await SessionModel.findOne({
      _id: body.sessionId,
      userId,
    }).lean();
    if (!session) throw AppError.notFound("Session not found");
    sessionId = session._id as Types.ObjectId;
  } else {
    const project = await ProjectModel.findOne({
      _id: body.projectId,
      userId,
      archived: false,
    })
      .select({ _id: 1 })
      .lean();
    if (!project) throw AppError.notFound("Project not found or archived");
    projectId = project._id as Types.ObjectId;
  }

  const maxBytes = env.MAX_UPLOAD_MB * 1024 * 1024;
  if (body.size > maxBytes) {
    throw new AppError(
      "PAYLOAD_TOO_LARGE",
      413,
      `Max ${env.MAX_UPLOAD_MB} MB per file`,
    );
  }

  basicMimeCheck(body.name, body.mime);
  if (projectId) {
    assertProjectSafeMime(body.name, body.mime);
  }

  const prefix = pickPrefix(body.mime);
  const storage = getStorage();

  await reserveQuota(userId, body.size);

  let doc: HydratedDocument<IFileDoc> | null = null;
  let reservationCreated = false;

  try {
    const presigned = await storage.presignPut(prefix, body.name, {
      mime: body.mime,
      expiresInSec: PRESIGN_TTL_SEC,
    });

    doc = (await FileDocModel.create({
      userId,
      ...(sessionId ? { sessionId } : {}),
      ...(projectId ? { projectId } : {}),
      origin: "upload",
      name: body.name,
      mime: body.mime,
      size: body.size,
      sha256: body.sha256 ?? "",
      version: 1,
      parentFileId: null,
      storage: { driver: "r2", key: presigned.key },
      status: "pending",
      indexStatus: projectId
        ? "disabled"
        : env.EMBEDDING_ENABLED
          ? "pending"
          : "disabled",
    })) as HydratedDocument<IFileDoc>;

    await createUploadReservation(doc._id, userId, body.size);
    reservationCreated = true;

    res.status(201).json({
      fileId: doc._id.toString(),
      key: presigned.key,
      uploadUrl: presigned.url,
      expiresAt: presigned.expiresAt,
      requiredHeaders: { "Content-Type": body.mime },
    });
  } catch (err) {
    if (doc) {
      if (reservationCreated) {
        await releaseReservation(doc._id, "presign_failed");
      } else {
        await releaseReservedBytes(userId, body.size);
      }

      await FileDocModel.deleteOne({ _id: doc._id });
    } else {
      await releaseReservedBytes(userId, body.size);
    }

    throw err;
  }
}

export async function completeUpload(
  req: Request,
  res: Response,
): Promise<void> {
  const id = parseFileId(req.params.id);
  const userId = getUserId(res);

  const doc = await FileDocModel.findOne({ _id: id, userId });
  if (!doc) throw AppError.notFound();

  // Cegah resurrection: parent (sesi/proyek) harus masih ada. Bila induk
  // sudah dihapus, bersihkan FileDoc dan tolak — mencegah file "hidup" lagi
  // di proyek/sesi yang sudah tiada sebelum sweep cleanup berjalan.
  if (doc.projectId) {
    const project = await ProjectModel.findOne({
      _id: doc.projectId,
      userId,
    })
      .select({ _id: 1, archived: 1 })
      .lean();
    if (!project) {
      await deleteFileDoc({ _id: doc._id, userId }).catch(() => {});
      throw AppError.notFound("Project no longer exists");
    }
    if (project.archived && doc.status === "pending") {
      doc.status = "failed";
      doc.error = "Project archived";
      await doc.save().catch(() => {});
      await releaseReservation(doc._id, "project_archived").catch(() => {});
      throw AppError.conflict("Project is archived");
    }
  } else if (doc.sessionId) {
    const sessionExists = await SessionModel.exists({
      _id: doc.sessionId,
      userId,
    });
    if (!sessionExists) {
      await deleteFileDoc({ _id: doc._id, userId }).catch(() => {});
      throw AppError.notFound("Session no longer exists");
    }
  }

  if (doc.status !== "pending") {
    if (doc.status === "failed") {
      throw AppError.conflict(`File is not pending (status: ${doc.status})`);
    }

    await commitReservation(doc._id);

    // A previous complete may have saved FileDoc as "processing" and then
    // crashed (or the worker was disabled) before enqueueIngestion ran.
    // Re-schedule with the *same* fileId so the file reaches "ready" and the
    // refreshed draft can send it. enqueueIngestion dedupes by fileId and
    // runIngestBody short-circuits for ready/failed, so repeat calls are
    // safe and do not double ingestion work.
    if (doc.status === "processing") {
      enqueueIngestion(doc._id.toString());
    }

    res.json({
      id: doc._id.toString(),
      name: doc.name,
      mime: doc.mime,
      size: doc.size,
      status: doc.status,
      indexStatus: doc.indexStatus ?? null,
    });
    return;
  }

  const storage = getStorage();
  const maxBytes = env.MAX_UPLOAD_MB * 1024 * 1024;

  const fail = async (
    code: string,
    status: number,
    message: string,
    deleteObject: boolean,
  ): Promise<never> => {
    doc.status = "failed";
    doc.error = message;
    await doc.save();
    await releaseReservation(doc._id, "complete_failed");

    if (deleteObject) {
      await storage.delete(doc.storage.key).catch(() => {});
    }

    throw new AppError(code, status, message);
  };

  let digest: Awaited<ReturnType<typeof digestObjectStream>>;

  try {
    const stream = await storage.getStream(doc.storage.key);
    digest = await digestObjectStream(stream, maxBytes, MAGIC_BYTES_LEN);
  } catch (err) {
    logger.error({ err, fileId: id }, "upload object read failed");
    return fail(
      "UPLOAD_MISSING",
      404,
      "Uploaded object not found in storage",
      false,
    );
  }

  if (digest.exceededMax || digest.size > maxBytes) {
    return fail("PAYLOAD_TOO_LARGE", 413, "Actual size exceeds limit", true);
  }

  if (digest.size !== doc.size) {
    return fail(
      "SIZE_MISMATCH",
      415,
      `Size mismatch: declared ${doc.size}, actual ${digest.size}`,
      true,
    );
  }

  if (doc.sha256 && doc.sha256.toLowerCase() !== digest.sha256.toLowerCase()) {
    return fail(
      "HASH_MISMATCH",
      415,
      "Uploaded bytes do not match sha256",
      true,
    );
  }

  let classification: Awaited<ReturnType<typeof classifyUpload>>;

  try {
    basicMimeCheck(doc.name, doc.mime);
    if (doc.projectId) {
      assertProjectSafeMime(doc.name, doc.mime);
    }
    classification = await classifyUpload(digest.sample, doc.name, digest.size);
    if (doc.projectId) {
      // Tolak media tersamar setelah klasifikasi byte: raster/video yang
      // di-rename, atau SVG teks yang menyamar sebagai ekstensi text.
      if (
        classification.mime.startsWith("image/") ||
        classification.mime.startsWith("video/")
      ) {
        throw projectMediaError();
      }
      if (detectSvgInSample(digest.sample)) {
        throw projectMediaError();
      }
    }
  } catch (err) {
    if (err instanceof AppError) {
      return fail(err.code, err.status, err.message, true);
    }

    logger.error({ err, fileId: id }, "upload verification failed");
    return fail("VERIFY_FAILED", 500, "File verification failed", true);
  }

  let acquired: Awaited<ReturnType<typeof acquireFileBlob>> | null = null;

  try {
    acquired = await acquireFileBlob({
      userId,
      sha256: digest.sha256,
      size: digest.size,
      storage: { driver: doc.storage.driver, key: doc.storage.key },
      newKey: doc.storage.key,
    });

    doc.storage.key = acquired.key;
    doc.blobId = acquired.blobId;
    doc.sha256 = digest.sha256;
    doc.mime = classification.mime;
    doc.status = classification.ingest ? "processing" : "ready";
    doc.error = undefined;
    doc.indexStatus =
      classification.ingest && !doc.projectId && env.EMBEDDING_ENABLED
        ? "pending"
        : "disabled";
    await doc.save();
  } catch (err) {
    if (acquired) {
      await releaseFileBlob(acquired.blobId).catch(() => {});
    }

    logger.error({ err, fileId: id }, "upload finalization failed");
    return fail(
      "VERIFY_FAILED",
      500,
      "File verification failed",
      acquired ? !acquired.deduped : true,
    );
  }

  await commitReservation(doc._id);

  if (classification.ingest) {
    enqueueIngestion(doc._id.toString());
  }

  res.json({
    id: doc._id.toString(),
    name: doc.name,
    mime: doc.mime,
    size: doc.size,
    status: doc.status,
    indexStatus: doc.indexStatus ?? null,
  });
}

export async function getFileMeta(req: Request, res: Response): Promise<void> {
  const id = parseFileId(req.params.id);
  const doc = await FileDocModel.findOne({
    _id: id,
    userId: getUserId(res),
  }).lean();
  if (!doc) throw AppError.notFound();

  res.json({
    id: doc._id.toString(),
    name: doc.name,
    mime: doc.mime,
    size: doc.size,
    version: doc.version,
    origin: doc.origin,
    status: doc.status,
    indexStatus: doc.indexStatus ?? null,
    error: doc.error ?? null,
    extract: doc.extract ?? null,
    summaryLine: doc.summaryLine ?? null,
    createdAt: doc.createdAt.toISOString(),
  });
}

function asciiFallback(name: string): string {
  return name.replace(/[^\x20-\x7e]+/g, "_").replace(/["\\]/g, "_");
}

function setDownloadSecurityHeaders(res: Response, mime: string): void {
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (mime.toLowerCase() === "image/svg+xml") {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  }
}

export async function downloadFile(req: Request, res: Response): Promise<void> {
  const id = parseFileId(req.params.id);
  const doc = await FileDocModel.findOne({
    _id: id,
    userId: getUserId(res),
  }).lean();
  if (!doc) throw AppError.notFound();
  assertNotExpired(doc);
  if (doc.status === "pending") {
    throw new AppError("UPLOAD_INCOMPLETE", 425, "File not uploaded yet");
  }

  const storage = getStorage();
  const stream = await storage.getStream(doc.storage.key);

  const encoded = encodeURIComponent(doc.name);
  const ascii = asciiFallback(doc.name);

  setDownloadSecurityHeaders(res, doc.mime);
  res.setHeader("Content-Type", doc.mime);
  res.setHeader("Content-Length", doc.size.toString());
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`,
  );

  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(Buffer.from(value))) {
        await new Promise<void>((r) => res.once("drain", () => r()));
      }
    }
    res.end();
  } catch (err) {
    logger.error({ err, fileId: doc._id.toString() }, "download stream error");
    if (!res.writableEnded) res.end();
  }
}

/**
 * GET /api/files/:id/office-preview.pdf
 * Konversi Word/PowerPoint ke PDF inline untuk viewer. Pemeriksaan akses,
 * status, expiry, dan sumber byte mengikuti alur /download.
 */
export async function getOfficePreview(
  req: Request,
  res: Response,
): Promise<void> {
  const id = parseFileId(req.params.id);
  const doc = await FileDocModel.findOne({
    _id: id,
    userId: getUserId(res),
  }).lean();
  if (!doc) throw AppError.notFound();
  assertNotExpired(doc);
  if (doc.status === "pending") {
    throw new AppError("UPLOAD_INCOMPLETE", 425, "File not uploaded yet");
  }
  if (doc.status !== "ready") {
    throw new AppError("FILE_NOT_READY", 409, "File is not ready");
  }
  if (!isOfficePreviewMime(doc.mime)) {
    throw new AppError(
      "UNSUPPORTED_MIME",
      415,
      "Preview not supported for this format",
    );
  }

  const storage = getStorage();
  const stream = await storage.getStream(doc.storage.key);
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > 100 * 1024 * 1024) {
        throw new AppError(
          "FILE_TOO_LARGE",
          413,
          "File too large for office preview",
        );
      }
      chunks.push(chunk);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  const pdf = await convertOfficeToPdf(
    doc._id.toString(),
    doc.version ?? 1,
    doc.mime,
    Buffer.concat(chunks),
  );

  const base = doc.name.replace(/\.[^.]+$/, "");
  const outName = `${base}.pdf`;
  const encoded = encodeURIComponent(outName);
  const ascii = outName.replace(/[^\x20-\x7e]/g, "_");

  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Length", pdf.length.toString());
  res.setHeader(
    "Content-Disposition",
    `inline; filename="${ascii}"; filename*=UTF-8''${encoded}`,
  );
  res.setHeader("Cache-Control", "private, max-age=60");
  res.end(pdf);
}

/**
 * Presigned URL GET untuk <img>/<video> FE (§7.4). Alasan bukan /download:
 * cookie lintas origin bermasalah dan seek video butuh range request.
 * Kepemilikan dicek; key R2 tidak pernah dikirim ke FE.
 */
export async function getFileUrl(req: Request, res: Response): Promise<void> {
  const id = parseFileId(req.params.id);
  const doc = await FileDocModel.findOne({
    _id: id,
    userId: getUserId(res),
  }).lean();
  if (!doc) throw AppError.notFound();
  assertNotExpired(doc);
  if (doc.status === "pending") {
    throw new AppError("UPLOAD_INCOMPLETE", 425, "File not uploaded yet");
  }

  const storage = getStorage();

  if (
    doc.origin === "upload" &&
    (doc.status === "failed" || !RASTER_MIMES.has(doc.mime))
  ) {
    throw new AppError("UNSUPPORTED_MIME", 415, "Use the download endpoint");
  }

  const url = await storage.presignGet(doc.storage.key, {
    expiresInSec: env.ASSET_URL_TTL_SECONDS,
  });

  res.json({
    url,
    mime: doc.mime,
    expiresAt: doc.expiresAt !== undefined ? doc.expiresAt.toISOString() : null,
    width: doc.mediaMeta?.width ?? null,
    height: doc.mediaMeta?.height ?? null,
    durationSec: doc.mediaMeta?.durationSec ?? null,
  });
}

export async function getFileContent(
  req: Request,
  res: Response,
): Promise<void> {
  const id = parseFileId(req.params.id);
  const doc = await FileDocModel.findOne({
    _id: id,
    userId: getUserId(res),
  }).lean();
  if (!doc) throw AppError.notFound();
  if (doc.status === "pending") {
    throw new AppError("UPLOAD_INCOMPLETE", 425, "File not uploaded yet");
  }

  assertNotExpired(doc);

  if (!isTextish(doc.mime, doc.name)) {
    throw new AppError("NOT_TEXT", 415, "File is binary; use /download");
  }

  if (doc.size === 0) {
    res.json({ text: "", truncated: false, size: 0 });
    return;
  }

  const storage = getStorage();
  const bytes = await storage.readBytes(
    doc.storage.key,
    MAX_CONTENT_PREVIEW_BYTES,
  );
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const truncated = doc.size > MAX_CONTENT_PREVIEW_BYTES;

  res.json({ text, truncated, size: doc.size });
}

/**
 * Hapus file beserta seluruh chunk-nya. Urutan:
 *   1. Hapus FileDoc dulu → memicu existence check di ingestion abort.
 *   2. Hapus chunks → search_attachment tidak bisa menemukan kontennya.
 *   3. Best-effort hapus objek R2.
 * Idempotent: pemanggilan ulang mengembalikan 404 (safe).
 */
export async function deleteFile(req: Request, res: Response): Promise<void> {
  const id = parseFileId(req.params.id);
  const doc = await deleteFileDoc({
    _id: new Types.ObjectId(id),
    userId: getUserId(res),
  });

  if (!doc) throw AppError.notFound();

  res.status(204).end();
}
