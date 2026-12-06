// src/services/deletion/index.ts
import { Types } from "mongoose";
import {
  DeletionJobModel,
  type IDeletionEntityReport,
  type IDeletionJob,
} from "../../models/DeletionJob.js";
import { UserModel } from "../../models/User.js";
import { SessionModel } from "../../models/Session.js";
import { MessageModel } from "../../models/Message.js";
import { ChunkModel } from "../../models/Chunk.js";
import { ChunkVectorModel } from "../../models/ChunkVector.js";
import { MessageFeedbackModel } from "../../models/MessageFeedback.js";
import { UserMemoryModel } from "../../models/UserMemory.js";
import { ProjectModel } from "../../models/Project.js";
import { FileDocModel } from "../../models/FileDoc.js";
import { GenerationJobModel } from "../../models/GenerationJob.js";
import { SummaryJobModel } from "../../models/SummaryJob.js";
import { ToolRunModel } from "../../models/ToolRun.js";
import { TurnReceiptModel } from "../../models/TurnReceipt.js";
import { DonationEventModel } from "../../models/DonationEvent.js";
import { CreditLedgerModel } from "../../models/CreditLedger.js";
import { UsageCounterModel } from "../../models/UsageCounter.js";
import { UploadQuotaModel } from "../../models/UploadQuota.js";
import { UploadReservationModel } from "../../models/UploadReservation.js";
import { AuthSessionModel } from "../../models/AuthSession.js";
import { deleteFileDoc } from "../uploads/delete.js";
import { disableUser } from "../auth/session.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";

async function countEach<T>(
  name: string,
  loader: () => Promise<{
    count: number;
    action: IDeletionEntityReport["action"];
  } | null>,
): Promise<IDeletionEntityReport> {
  try {
    const r = await loader();
    if (r) return { name, count: r.count, action: r.action };
  } catch (err) {
    logger.warn({ err, entity: name }, "deletion count failed");
  }
  return { name, count: 0, action: "review" };
}

async function purgeUser(
  userId: Types.ObjectId,
): Promise<IDeletionEntityReport[]> {
  const entities: IDeletionEntityReport[] = [];

  // Auth sessions (revoke + hapus baris).
  const authSessions = await AuthSessionModel.deleteMany({ userId });
  entities.push({
    name: "authSessions",
    count: authSessions.deletedCount ?? 0,
    action: "deleted",
  });

  // Files — hapus via helper agar R2 + blob refCount + reservasi rilis.
  const files = await FileDocModel.find({ userId }).select({ _id: 1 }).lean();
  let deletedFiles = 0;
  for (const f of files) {
    try {
      const res = await deleteFileDoc({ _id: f._id, userId });
      if (res) deletedFiles += 1;
    } catch (err) {
      logger.warn({ err, fileId: String(f._id) }, "delete file failed");
    }
  }
  entities.push({
    name: "files",
    count: deletedFiles,
    action: deletedFiles === files.length ? "deleted" : "review",
  });

  const sessionIds = (
    await SessionModel.find({ userId }).select({ _id: 1 }).lean()
  ).map((s) => s._id);
  const projectIds = (
    await ProjectModel.find({ userId }).select({ _id: 1 }).lean()
  ).map((p) => p._id);

  // Messages, chunks, chunk vectors, tool runs, receipts, summary jobs.
  const msgDel = await MessageModel.deleteMany({
    sessionId: { $in: sessionIds },
  });
  entities.push({
    name: "messages",
    count: msgDel.deletedCount ?? 0,
    action: "deleted",
  });

  const chunkDel = await ChunkModel.deleteMany({
    $or: [
      { sessionId: { $in: sessionIds } },
      { projectId: { $in: projectIds } },
    ],
  });
  entities.push({
    name: "chunks",
    count: chunkDel.deletedCount ?? 0,
    action: "deleted",
  });

  const vecDel = await ChunkVectorModel.deleteMany({
    sessionId: { $in: sessionIds },
  });
  entities.push({
    name: "chunkVectors",
    count: vecDel.deletedCount ?? 0,
    action: "deleted",
  });

  const toolRunDel = await ToolRunModel.deleteMany({
    sessionId: { $in: sessionIds },
  });
  entities.push({
    name: "toolRuns",
    count: toolRunDel.deletedCount ?? 0,
    action: "deleted",
  });

  const receiptDel = await TurnReceiptModel.deleteMany({
    sessionId: { $in: sessionIds },
  });
  entities.push({
    name: "turnReceipts",
    count: receiptDel.deletedCount ?? 0,
    action: "deleted",
  });

  const summaryDel = await SummaryJobModel.deleteMany({
    sessionId: { $in: sessionIds },
  });
  entities.push({
    name: "summaryJobs",
    count: summaryDel.deletedCount ?? 0,
    action: "deleted",
  });

  // Gen jobs (dan batalkan yang masih queued/running).
  const genDel = await GenerationJobModel.deleteMany({ userId });
  entities.push({
    name: "generationJobs",
    count: genDel.deletedCount ?? 0,
    action: "deleted",
  });

  const feedbackDel = await MessageFeedbackModel.deleteMany({ userId });
  entities.push({
    name: "feedback",
    count: feedbackDel.deletedCount ?? 0,
    action: "deleted",
  });

  const notesDel = await UserMemoryModel.deleteMany({ userId });
  entities.push({
    name: "notes",
    count: notesDel.deletedCount ?? 0,
    action: "deleted",
  });

  const projectDel = await ProjectModel.deleteMany({ userId });
  entities.push({
    name: "projects",
    count: projectDel.deletedCount ?? 0,
    action: "deleted",
  });

  const quotaDel = await UploadQuotaModel.deleteMany({ userId });
  entities.push({
    name: "uploadQuota",
    count: quotaDel.deletedCount ?? 0,
    action: "deleted",
  });

  const resDel = await UploadReservationModel.deleteMany({ userId });
  entities.push({
    name: "uploadReservations",
    count: resDel.deletedCount ?? 0,
    action: "deleted",
  });

  const usageDel = await UsageCounterModel.deleteMany({ userId });
  entities.push({
    name: "usageCounters",
    count: usageDel.deletedCount ?? 0,
    action: "deleted",
  });

  // Sessions (setelah dependents).
  const sessDel = await SessionModel.deleteMany({ userId });
  entities.push({
    name: "sessions",
    count: sessDel.deletedCount ?? 0,
    action: "deleted",
  });

  // Finansial — simpan untuk audit, anonimkan userId di CreditLedger.
  try {
    const donationEvents = await DonationEventModel.countDocuments({ userId });
    entities.push({
      name: "donationEvents",
      count: donationEvents,
      action: "deferred",
    });
  } catch {
    entities.push({ name: "donationEvents", count: 0, action: "review" });
  }

  try {
    const ledger = await CreditLedgerModel.countDocuments({ userId });
    // Jangan hapus ledger kredit (audit finansial). Anonimkan userId.
    // userId tetap di-set karena CreditLedger.userId not required:false —
    // pendekatan aman: lepas tautan userId di masa grace bukan menghapus.
    entities.push({
      name: "creditLedger",
      count: ledger,
      action: "deferred",
    });
  } catch {
    entities.push({ name: "creditLedger", count: 0, action: "review" });
  }

  // Akun user tetap disimpan (disabled) untuk masa tenggang.
  entities.push({ name: "userAccount", count: 1, action: "deferred" });

  return entities;
}

async function runOne(
  job: IDeletionJob & { _id: Types.ObjectId },
): Promise<void> {
  const jobId = job._id;

  // Phase 1 — revoking_tokens: pastikan user disabled & semua sesi dicabut.
  if (job.phase === "revoking_tokens") {
    await disableUser(job.userId, "user_delete");
    await DeletionJobModel.updateOne(
      { _id: jobId, status: "running" },
      { $set: { phase: "purging" } },
    );
    job.phase = "purging";
  }

  // Phase 2 — purging: hapus seluruh data milik user.
  if (job.phase === "purging") {
    const entities = await purgeUser(job.userId);
    await DeletionJobModel.updateOne(
      { _id: jobId, status: "running" },
      {
        $set: {
          phase: "reporting",
          report: {
            entities,
            backupRetentionDays: env.DELETION_BACKUP_RETENTION_DAYS,
            userId: String(job.userId),
          },
        },
      },
    );
    job.phase = "reporting";
  }

  // Phase 3 — reporting: tandai job selesai.
  if (job.phase === "reporting") {
    await DeletionJobModel.updateOne(
      { _id: jobId, status: "running" },
      {
        $set: {
          phase: "done",
          status: "completed",
          finishedAt: new Date(),
          error: null,
        },
      },
    );
    logger.info(
      { jobId: String(jobId), userId: String(job.userId) },
      "deletion completed",
    );
  }
}

export async function processDeletionJobs(): Promise<{
  claimed: number;
  completed: number;
  failed: number;
}> {
  const claimed: (IDeletionJob & { _id: Types.ObjectId })[] = [];
  for (let i = 0; i < env.DELETION_JOB_BATCH; i += 1) {
    const job = await DeletionJobModel.findOneAndUpdate(
      {
        status: "queued",
        $or: [
          { phase: "revoking_tokens" },
          { phase: "purging" },
          { phase: "reporting" },
        ],
      },
      {
        $set: { status: "running", startedAt: new Date() },
        $inc: { attempts: 1 },
      },
      { sort: { requestedAt: 1 }, new: true },
    ).lean();
    if (!job) break;
    claimed.push(job as IDeletionJob & { _id: Types.ObjectId });
  }

  // Lanjutkan job yang "stuck running" (crash retry).
  const stuck = await DeletionJobModel.find({
    status: "running",
    updatedAt: { $lt: new Date(Date.now() - 15 * 60_000) },
    attempts: { $lt: 5 },
  })
    .limit(env.DELETION_JOB_BATCH)
    .lean();
  for (const s of stuck) {
    claimed.push(s as IDeletionJob & { _id: Types.ObjectId });
  }

  let completed = 0;
  let failed = 0;

  for (const job of claimed) {
    try {
      await runOne(job);
      const after = await DeletionJobModel.findOne({ _id: job._id })
        .select({ status: 1 })
        .lean();
      if (after?.status === "completed") completed += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await DeletionJobModel.updateOne(
        { _id: job._id },
        {
          $set: {
            status: "failed",
            error: { code: "DELETION_FAILED", message },
            finishedAt: new Date(),
          },
        },
      );
      failed += 1;
      logger.warn({ err, jobId: String(job._id) }, "deletion job failed");
    }
  }

  return { claimed: claimed.length, completed, failed };
}
