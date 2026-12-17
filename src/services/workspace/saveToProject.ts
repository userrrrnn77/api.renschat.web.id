// src/services/workspace/saveToProject.ts
//
// Phase 5 — copy FileDoc generated → FileDoc project (origin="upload",
// projectId set). Bytes disalin ke storage baru sehingga artefak project
// independen dari TTL/expiry source.
//
// Kontrak:
//   - Kepemilikan project diverifikasi lewat `registerProjectVerifier`
//     (dipanggil sekali dari startup). Tanpa registrasi → error jelas.
//   - Sumber harus FileDoc generated di sesi ini (userId+sessionId match).
//   - Tetap dapat dipanggil setelah TTL scratch karena membaca bytes
//     dari storage (R2), bukan scratch.
//   - Idempoten berdasarkan (projectId, name, sha256).
import { Types } from "mongoose";
import { FileDocModel } from "../../models/FileDoc.js";
import { AppError } from "../../middleware/error.js";
import { getStorage, pickPrefix } from "../../storage/index.js";

type VerifyProjectFn = (
  userId: Types.ObjectId,
  projectId: Types.ObjectId,
) => Promise<boolean>;

let verifyProjectHook: VerifyProjectFn | null = null;

/**
 * Registrasi helper verifikasi kepemilikan project. Contoh di server.ts:
 *
 *   import { ProjectModel } from "./src/models/Project.js";
 *   registerProjectVerifier(async (userId, projectId) => {
 *     return Boolean(await ProjectModel.exists({ _id: projectId, userId }));
 *   });
 */
export function registerProjectVerifier(fn: VerifyProjectFn): void {
  verifyProjectHook = fn;
}

export interface SaveToProjectInput {
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  fileId: Types.ObjectId;
  projectId: Types.ObjectId;
  name?: string;
}

export interface SaveToProjectResult {
  fileId: string;
  name: string;
  mime: string;
  size: number;
  version: number;
  projectId: string;
  reused: boolean;
}

export async function saveToProject(
  input: SaveToProjectInput,
): Promise<SaveToProjectResult> {
  if (!verifyProjectHook) {
    throw new AppError(
      "PROJECT_VERIFIER_MISSING",
      500,
      "Project verifier belum diregistrasi (registerProjectVerifier).",
    );
  }
  if (!(await verifyProjectHook(input.userId, input.projectId))) {
    throw AppError.notFound("Project tidak ditemukan.");
  }

  const source = await FileDocModel.findOne({
    _id: input.fileId,
    userId: input.userId,
    sessionId: input.sessionId,
    origin: "generated",
    status: "ready",
    expired: { $ne: true },
  }).lean();

  if (!source) {
    throw AppError.notFound(
      "File sumber tidak ditemukan atau tidak dapat diakses.",
    );
  }

  const targetName = (input.name?.trim() || source.name).trim();
  if (!targetName) {
    throw new AppError("PROJECT_NAME_INVALID", 400, "Nama file tidak valid.");
  }
  if (/^[a-f0-9]{24}$/i.test(targetName)) {
    throw new AppError(
      "PROJECT_NAME_INVALID",
      400,
      "Nama file tidak boleh berupa ID hex.",
    );
  }

  // Idempotensi: (projectId, name, sha256) sudah ada → reuse.
  const existing = await FileDocModel.findOne({
    userId: input.userId,
    projectId: input.projectId,
    sessionId: null,
    origin: "upload",
    name: targetName,
    sha256: source.sha256,
    status: "ready",
  })
    .sort({ version: -1 })
    .lean();

  if (existing) {
    return {
      fileId: String(existing._id),
      name: existing.name,
      mime: existing.mime,
      size: existing.size,
      version: existing.version,
      projectId: String(input.projectId),
      reused: true,
    };
  }

  // Bump version di scope project (nama target).
  const prev = await FileDocModel.findOne({
    userId: input.userId,
    projectId: input.projectId,
    sessionId: null,
    origin: "upload",
    name: targetName,
  })
    .sort({ version: -1 })
    .lean();
  const nextVersion = prev ? prev.version + 1 : 1;
  const parentId = prev ? prev._id : null;

  // Salin bytes ke storage baru.
  const storage = getStorage();
  const raw = await storage.readBytes(source.storage.key);
  const buf = Buffer.from(raw);
  const prefix = pickPrefix(source.mime);
  const ref = await storage.put(
    buf,
    { mime: source.mime, name: targetName },
    prefix,
  );

  // File project = origin "upload", projectId set, sessionId null.
  const doc = await FileDocModel.create({
    userId: input.userId,
    sessionId: undefined,
    projectId: input.projectId,
    origin: "upload",
    name: targetName,
    mime: source.mime,
    size: buf.length,
    sha256: source.sha256,
    version: nextVersion,
    parentFileId: parentId,
    storage: ref,
    status: "ready",
    indexStatus: "disabled",
    ...(source.appearance ? { appearance: source.appearance } : {}),
  });

  return {
    fileId: String(doc._id),
    name: doc.name,
    mime: doc.mime,
    size: doc.size,
    version: doc.version,
    projectId: String(input.projectId),
    reused: false,
  };
}
