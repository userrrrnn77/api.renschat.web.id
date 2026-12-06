// src/services/export/index.ts
import { Types } from "mongoose";
import JSZip from "jszip";
import { ExportJobModel, type IExportJob } from "../../models/ExportJob.js";
import { SessionModel } from "../../models/Session.js";
import { MessageModel } from "../../models/Message.js";
import { UserMemoryModel } from "../../models/UserMemory.js";
import { MessageFeedbackModel } from "../../models/MessageFeedback.js";
import { ProjectModel } from "../../models/Project.js";
import { UserModel } from "../../models/User.js";
import { FileDocModel } from "../../models/FileDoc.js";
import { GenerationJobModel } from "../../models/GenerationJob.js";
import { getStorage } from "../../storage/index.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";

const EXPORT_KEY_PREFIX = "exports";

interface ExportScope {
  userId: Types.ObjectId;
  kind: "account" | "conversation";
  conversationId?: Types.ObjectId;
}

interface ExportManifest {
  userId: string;
  kind: "account" | "conversation";
  generatedAt: string;
  sessions: number;
  messages: number;
  notes: number;
  files: number;
  feedback: number;
  projects: number;
  generationJobs: number;
  attachmentsNote: string;
  totalBytes: number;
}

const ATTACHMENTS_NOTE =
  "Lampiran biner (isi file) tidak disertakan dalam ZIP ini karena alasan ukuran. " +
  "Selama akun masih aktif, Anda dapat mengunduh tiap lampiran lewat endpoint " +
  "/api/files/:id/url. Metadata lampiran (nama, mime, ukuran, sha256) tetap " +
  "disertakan di files.json.";

function stripPassword(u: Record<string, unknown>): Record<string, unknown> {
  const { passwordHash: _ignored, ...rest } = u;
  void _ignored;
  return rest;
}

async function buildZip(scope: ExportScope): Promise<{
  buffer: Buffer;
  manifest: ExportManifest;
}> {
  const { userId, kind } = scope;

  const [user, sessions, notes, projects] = await Promise.all([
    UserModel.findById(userId).lean(),
    SessionModel.find(
      kind === "conversation" && scope.conversationId
        ? { userId, _id: scope.conversationId }
        : { userId },
    )
      .sort({ createdAt: 1 })
      .lean(),
    UserMemoryModel.findOne({ userId }).lean(),
    ProjectModel.find({ userId }).lean(),
  ]);

  if (!user) throw new Error("export: user not found");

  const sessionIds = sessions.map((s) => s._id);

  const [messages, files, feedback, generationJobs] = await Promise.all([
    MessageModel.find({ sessionId: { $in: sessionIds } })
      .sort({ createdAt: 1 })
      .lean(),
    FileDocModel.find({ userId })
      .select({
        _id: 1,
        sessionId: 1,
        projectId: 1,
        origin: 1,
        name: 1,
        mime: 1,
        size: 1,
        sha256: 1,
        status: 1,
        kind: 1,
        createdAt: 1,
        expiresAt: 1,
        expired: 1,
      })
      .lean(),
    MessageFeedbackModel.find({ userId }).lean(),
    GenerationJobModel.find({ userId })
      .select({
        _id: 1,
        sessionId: 1,
        kind: 1,
        engine: 1,
        status: 1,
        fileId: 1,
        creditCost: 1,
        refunded: 1,
        queuedAt: 1,
        startedAt: 1,
        finishedAt: 1,
        createdAt: 1,
      })
      .lean(),
  ]);

  const zip = new JSZip();
  zip.file(
    "README.txt",
    [
      "RensChat — arsip data akun",
      "==========================",
      `Dibuat: ${new Date().toISOString()}`,
      `Cakupan: ${kind === "account" ? "seluruh akun" : "satu percakapan"}`,
      "",
      "Isi:",
      "  user.json              — profil akun (tanpa hash password)",
      "  sessions.json          — daftar percakapan",
      "  messages/<session>.json — pesan per percakapan",
      "  notes.json             — catatan memori pengguna",
      "  feedback.json          — rating & catatan feedback",
      "  projects.json          — proyek",
      "  files.json             — metadata lampiran (tanpa isi biner)",
      "  generation-jobs.json   — job media (metadata)",
      "",
      ATTACHMENTS_NOTE,
      "",
    ].join("\n"),
  );

  zip.file(
    "user.json",
    JSON.stringify(
      stripPassword({
        id: String(user._id),
        email: user.email,
        name: user.name,
        timezone: user.timezone,
        authProviders: user.authProviders,
        avatarUrl: user.avatarUrl ?? null,
        donorSince: user.donorSince ?? null,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      }),
      null,
      2,
    ),
  );

  zip.file(
    "sessions.json",
    JSON.stringify(
      sessions.map((s) => ({
        id: String(s._id),
        title: s.title,
        titleAuto: s.titleAuto,
        pinned: s.pinned,
        archived: s.archived,
        projectId: s.projectId ? String(s.projectId) : null,
        lastMessageAt: s.lastMessageAt ?? null,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      })),
      null,
      2,
    ),
  );

  const messagesDir = zip.folder("messages")!;
  for (const session of sessions) {
    const rows = messages
      .filter((m) => String(m.sessionId) === String(session._id))
      .map((m) => ({
        id: String(m._id),
        role: m.role,
        status: m.status,
        blocks: m.blocks,
        attachmentIds: (m.attachmentIds ?? []).map(String),
        sources: m.sources ?? null,
        usage: m.usage ?? null,
        errorCode: m.errorCode ?? null,
        createdAt: m.createdAt,
      }));
    messagesDir.file(
      `${String(session._id)}.json`,
      JSON.stringify(rows, null, 2),
    );
  }

  zip.file("notes.json", JSON.stringify(notes?.notes ?? [], null, 2));
  zip.file(
    "projects.json",
    JSON.stringify(
      projects.map((p) => ({
        id: String(p._id),
        name: p.name,
        description: p.description,
        archived: p.archived,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      })),
      null,
      2,
    ),
  );
  zip.file(
    "feedback.json",
    JSON.stringify(
      feedback.map((f) => ({
        sessionId: String(f.sessionId),
        messageId: String(f.messageId),
        rating: f.rating,
        reason: f.reason ?? null,
        note: f.note ?? null,
        promptVersion: f.promptVersion ?? null,
        taskCategory: f.taskCategory ?? null,
        createdAt: f.createdAt,
      })),
      null,
      2,
    ),
  );
  zip.file(
    "files.json",
    JSON.stringify(
      files.map((f) => ({
        id: String(f._id),
        sessionId: f.sessionId ? String(f.sessionId) : null,
        projectId: f.projectId ? String(f.projectId) : null,
        origin: f.origin,
        name: f.name,
        mime: f.mime,
        size: f.size,
        sha256: f.sha256,
        status: f.status,
        kind: f.kind ?? null,
        expiresAt: f.expiresAt ?? null,
        expired: f.expired ?? null,
        createdAt: f.createdAt,
        note: "Isi biner tidak disertakan. Unduh lewat /api/files/:id/url selama akun aktif.",
      })),
      null,
      2,
    ),
  );
  zip.file(
    "generation-jobs.json",
    JSON.stringify(
      generationJobs.map((j) => ({
        id: String(j._id),
        sessionId: String(j.sessionId),
        kind: j.kind,
        engine: j.engine,
        status: j.status,
        fileId: j.fileId ? String(j.fileId) : null,
        creditCost: j.creditCost,
        refunded: j.refunded,
        queuedAt: j.queuedAt,
        startedAt: j.startedAt ?? null,
        finishedAt: j.finishedAt ?? null,
        createdAt: j.createdAt,
      })),
      null,
      2,
    ),
  );

  const buffer = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });

  const manifest: ExportManifest = {
    userId: String(userId),
    kind,
    generatedAt: new Date().toISOString(),
    sessions: sessions.length,
    messages: messages.length,
    notes: notes?.notes?.length ?? 0,
    files: files.length,
    feedback: feedback.length,
    projects: projects.length,
    generationJobs: generationJobs.length,
    attachmentsNote: ATTACHMENTS_NOTE,
    totalBytes: buffer.byteLength,
  };

  return { buffer, manifest };
}

type ExportJobDoc = IExportJob & { _id: Types.ObjectId };

async function runOne(job: ExportJobDoc): Promise<void> {
  const jobId = job._id;
  try {
    const { buffer, manifest } = await buildZip({
      userId: job.userId,
      kind: job.kind,
      ...(job.conversationId ? { conversationId: job.conversationId } : {}),
    });

    if (buffer.byteLength > env.EXPORT_MAX_BYTES) {
      throw new Error(
        `export too large: ${buffer.byteLength} > ${env.EXPORT_MAX_BYTES}`,
      );
    }

    const key = `${EXPORT_KEY_PREFIX}/${job.userId}/${String(jobId)}.zip`;
    await getStorage().writeAt(key, buffer, "application/zip");

    const expiresAt = new Date(Date.now() + env.EXPORT_TTL_HOURS * 3_600_000);

    await ExportJobModel.updateOne(
      { _id: jobId, status: "running" },
      {
        $set: {
          status: "ready",
          artifactKey: key,
          artifactSize: buffer.byteLength,
          report: manifest,
          finishedAt: new Date(),
          expiresAt,
          error: null,
        },
      },
    );

    logger.info(
      {
        jobId: String(jobId),
        userId: String(job.userId),
        size: buffer.byteLength,
      },
      "export job ready",
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await ExportJobModel.updateOne(
      { _id: jobId, status: "running" },
      {
        $set: {
          status: "failed",
          error: { code: "EXPORT_FAILED", message },
          finishedAt: new Date(),
        },
      },
    );
    logger.warn({ err, jobId: String(jobId) }, "export job failed");
  }
}

export async function processExportJobs(): Promise<{
  claimed: number;
  succeeded: number;
  failed: number;
}> {
  const claimed: ExportJobDoc[] = [];
  for (let i = 0; i < env.EXPORT_JOB_BATCH; i += 1) {
    const job = await ExportJobModel.findOneAndUpdate(
      { status: "queued" },
      {
        $set: { status: "running", startedAt: new Date() },
        $inc: { attempts: 1 },
      },
      { sort: { requestedAt: 1 }, new: true },
    ).lean();
    if (!job) break;
    claimed.push(job as ExportJobDoc);
  }

  let succeeded = 0;
  let failed = 0;

  for (const job of claimed) {
    await runOne(job);
    const after = await ExportJobModel.findOne({ _id: job._id })
      .select({ status: 1 })
      .lean();
    if (after?.status === "ready") succeeded += 1;
    else failed += 1;
  }

  return { claimed: claimed.length, succeeded, failed };
}

/**
 * Hapus objek R2 untuk ekspor yang sudah lewat `expiresAt`, lalu tandai
 * status = "expired". Metadata tetap disimpan agar riwayat ekspor bisa
 * ditinjau; bersih-bersih metadata bisa dilakukan manual/admin.
 */
export async function purgeExpiredExports(): Promise<number> {
  const now = new Date();
  const storage = getStorage();
  let purged = 0;

  const candidates = await ExportJobModel.find({
    status: "ready",
    expiresAt: { $lte: now },
    artifactKey: { $ne: null },
  })
    .select({ _id: 1, artifactKey: 1 })
    .limit(50)
    .lean();

  for (const job of candidates) {
    try {
      if (job.artifactKey) {
        await storage.delete(job.artifactKey);
      }
      await ExportJobModel.updateOne(
        { _id: job._id, status: "ready" },
        {
          $set: {
            status: "expired",
            artifactKey: null,
            artifactSize: null,
          },
        },
      );
      purged += 1;
    } catch (err) {
      logger.warn(
        { err, jobId: String(job._id) },
        "purge expired export failed",
      );
    }
  }

  return purged;
}
