import { Types } from "mongoose";
import { FileDocModel } from "../../models/FileDoc.js";
import { MessageModel } from "../../models/Message.js";
import { UploadReservationModel } from "../../models/UploadReservation.js";
import { uploadQuotaConfig } from "../../config/uploadQuota.js";

type FileDocFilter = Record<string, unknown>;

type OrphanCandidate = { _id: Types.ObjectId; size: number };
type MessageWithAttachments = { attachmentIds?: Types.ObjectId[] };

export const LIFECYCLE_RETENTION_POLICY = {
  pendingUploadMs: uploadQuotaConfig.pendingRetentionMs,
  failedUploadMs: 24 * 60 * 60_000,
  orphanUploadMs: 60 * 60_000,
  expiredMediaMetadataMs: 7 * 24 * 60 * 60_000,
  reservationTtlMs: uploadQuotaConfig.reservationTtlMs,
  dryRunDefault: true,
} as const;

export interface LifecycleDryRunReport {
  dryRun: true;
  generatedAt: string;
  policy: typeof LIFECYCLE_RETENTION_POLICY;
  uploads: {
    pendingStale: { count: number; bytes: number };
    processingStale: { count: number; bytes: number };
    failedStale: { count: number; bytes: number };
    orphanReady: { count: number; bytes: number };
  };
  media: {
    expiredObjects: { count: number; bytes: number };
    purgeableMetadata: { count: number };
  };
  reservations: {
    expiredActive: { count: number };
  };
}

async function sumSize(filter: FileDocFilter): Promise<number> {
  const rows = await FileDocModel.aggregate([
    { $match: filter },
    { $group: { _id: null, bytes: { $sum: "$size" } } },
  ]);

  return Number(rows[0]?.bytes ?? 0);
}

export async function buildLifecycleDryRun(
  now = new Date(),
): Promise<LifecycleDryRunReport> {
  const pendingCutoff = new Date(
    now.getTime() - LIFECYCLE_RETENTION_POLICY.pendingUploadMs,
  );
  const failedCutoff = new Date(
    now.getTime() - LIFECYCLE_RETENTION_POLICY.failedUploadMs,
  );
  const orphanCutoff = new Date(
    now.getTime() - LIFECYCLE_RETENTION_POLICY.orphanUploadMs,
  );

  const pendingFilter: FileDocFilter = {
    status: "pending",
    createdAt: { $lt: pendingCutoff },
  };
  const processingFilter: FileDocFilter = {
    status: "processing",
    createdAt: { $lt: pendingCutoff },
  };
  const failedFilter: FileDocFilter = {
    status: "failed",
    createdAt: { $lt: failedCutoff },
  };
  const expiredMediaFilter: FileDocFilter = {
    origin: "generated",
    expired: { $ne: true },
    expiresAt: { $ne: null, $lte: now },
  };

  const [
    pendingCount,
    pendingBytes,
    processingCount,
    processingBytes,
    failedCount,
    failedBytes,
    expiredMediaCount,
    expiredMediaBytes,
    purgeableMediaCount,
    expiredReservationCount,
  ] = await Promise.all([
    FileDocModel.countDocuments(pendingFilter),
    sumSize(pendingFilter),
    FileDocModel.countDocuments(processingFilter),
    sumSize(processingFilter),
    FileDocModel.countDocuments(failedFilter),
    sumSize(failedFilter),
    FileDocModel.countDocuments(expiredMediaFilter),
    sumSize(expiredMediaFilter),
    FileDocModel.countDocuments({
      origin: "generated",
      purgeAt: { $ne: null, $lte: now },
    } as FileDocFilter),
    UploadReservationModel.countDocuments({
      status: "active",
      expiresAt: { $lte: now },
    }),
  ]);

  const orphanFilter: FileDocFilter = {
    origin: "upload",
    status: "ready",
    createdAt: { $lt: orphanCutoff },
  };

  const orphanCandidates = (await FileDocModel.find(orphanFilter)
    .select({ _id: 1, size: 1 })
    .limit(500)
    .lean()) as unknown as OrphanCandidate[];

  let orphanReadyCount = 0;
  let orphanReadyBytes = 0;

  if (orphanCandidates.length > 0) {
    const ids = orphanCandidates.map((c) => c._id);
    const referencingMessages = (await MessageModel.find({
      attachmentIds: { $in: ids },
    })
      .select({ attachmentIds: 1 })
      .lean()) as unknown as MessageWithAttachments[];

    const referenced = new Set<string>();

    for (const message of referencingMessages) {
      for (const attachmentId of message.attachmentIds ?? []) {
        referenced.add(String(attachmentId));
      }
    }

    for (const candidate of orphanCandidates) {
      if (referenced.has(String(candidate._id))) continue;
      orphanReadyCount++;
      orphanReadyBytes += candidate.size;
    }
  }

  return {
    dryRun: true,
    generatedAt: now.toISOString(),
    policy: LIFECYCLE_RETENTION_POLICY,
    uploads: {
      pendingStale: { count: pendingCount, bytes: pendingBytes },
      processingStale: { count: processingCount, bytes: processingBytes },
      failedStale: { count: failedCount, bytes: failedBytes },
      orphanReady: { count: orphanReadyCount, bytes: orphanReadyBytes },
    },
    media: {
      expiredObjects: {
        count: expiredMediaCount,
        bytes: expiredMediaBytes,
      },
      purgeableMetadata: { count: purgeableMediaCount },
    },
    reservations: {
      expiredActive: { count: expiredReservationCount },
    },
  };
}
