import { Types } from "mongoose";
import { AppError } from "../../middleware/error.js";
import { FileDocModel } from "../../models/FileDoc.js";
import { UploadQuotaModel } from "../../models/UploadQuota.js";
import { UploadReservationModel } from "../../models/UploadReservation.js";
import { uploadQuotaConfig } from "../../config/uploadQuota.js";
import { logger } from "../../config/logger.js";

async function adjustQuota(
  userId: Types.ObjectId,
  deltaReserved: number,
  deltaUsed: number,
): Promise<void> {
  // Pipeline form is required: both counters must be clamped at zero
  // atomically and in the same write. `updatePipeline: true` tells Mongoose
  // this array is an aggregation pipeline, not a malformed UpdateQuery.
  // The earlier `as never` cast hid the missing option and the runtime
  // rejected it inside completeUpload → commitReservation → adjustQuota.
  await UploadQuotaModel.updateOne(
    { userId },
    [
      {
        $set: {
          reservedBytes: {
            $max: [0, { $add: ["$reservedBytes", deltaReserved] }],
          },
          usedBytes: {
            $max: [0, { $add: ["$usedBytes", deltaUsed] }],
          },
          updatedAt: new Date(),
        },
      },
    ],
    { updatePipeline: true },
  );
}

export async function ensureQuota(userId: Types.ObjectId): Promise<void> {
  await UploadQuotaModel.updateOne(
    { userId },
    {
      $setOnInsert: {
        userId,
        limitBytes: uploadQuotaConfig.defaultLimitBytes,
        usedBytes: 0,
        reservedBytes: 0,
      },
    },
    { upsert: true },
  );
}

export async function reserveQuota(
  userId: Types.ObjectId,
  bytes: number,
): Promise<void> {
  await ensureQuota(userId);

  const updated = await UploadQuotaModel.findOneAndUpdate(
    {
      userId,
      $expr: {
        $lte: [
          { $add: ["$usedBytes", "$reservedBytes", bytes] },
          "$limitBytes",
        ],
      },
    },
    { $inc: { reservedBytes: bytes } },
    { new: true },
  ).lean();

  if (!updated) {
    throw new AppError("QUOTA_EXCEEDED", 413, "Upload quota exceeded");
  }
}

export async function releaseReservedBytes(
  userId: Types.ObjectId,
  bytes: number,
): Promise<void> {
  await adjustQuota(userId, -bytes, 0);
}

export async function createUploadReservation(
  fileId: Types.ObjectId,
  userId: Types.ObjectId,
  bytes: number,
): Promise<void> {
  await UploadReservationModel.create({
    fileId,
    userId,
    bytes,
    status: "active",
    expiresAt: new Date(Date.now() + uploadQuotaConfig.reservationTtlMs),
  });
}

export async function commitReservation(
  fileId: Types.ObjectId | string,
): Promise<boolean> {
  const id = typeof fileId === "string" ? new Types.ObjectId(fileId) : fileId;

  // Phase 1: ensure the reservation is in `committed`. Idempotent — a second
  // caller finds it already committed and does not touch the status again.
  // Previously the status flipped to committed *before* the quota counter
  // moved, so a failure here left committed-but-not-counted records with no
  // way to recover: the next call's filter `{status: "active"}` missed them.
  await UploadReservationModel.updateOne(
    { fileId: id, status: "active" },
    { $set: { status: "committed", committedAt: new Date() } },
  );

  // Phase 2: atomically claim the quota application. Only one caller wins;
  // concurrent retries or double completeUpload calls see the claim taken and
  // return without re-applying, so usedBytes/reservedBytes cannot double-count.
  const claimed = await UploadReservationModel.findOneAndUpdate(
    {
      fileId: id,
      status: "committed",
      quotaAppliedAt: null,
      quotaApplyingAt: null,
    },
    { $set: { quotaApplyingAt: new Date() } },
    { new: true },
  ).lean();

  if (!claimed) {
    // Either quota already applied, another caller is applying, or the
    // reservation is not committed (e.g. released). Report success only if
    // it is fully applied.
    const existing = await UploadReservationModel.findOne({ fileId: id })
      .select({ status: 1, quotaAppliedAt: 1 })
      .lean();
    return (
      !!existing &&
      existing.status === "committed" &&
      existing.quotaAppliedAt instanceof Date
    );
  }

  // Phase 3: apply the atomic delta.
  try {
    await adjustQuota(claimed.userId, -claimed.bytes, claimed.bytes);
  } catch (err) {
    // Release the claim so a future retry can attempt again. If this cleanup
    // itself fails, the next reader sees quotaApplyingAt set and treats the
    // reservation as "in progress"; the inspection script surfaces it.
    await UploadReservationModel.updateOne(
      { _id: claimed._id, quotaApplyingAt: { $ne: null } },
      { $unset: { quotaApplyingAt: "" } },
    ).catch(() => {});
    throw err;
  }

  // Phase 4: mark applied. If this write fails, quotaApplyingAt stays set
  // and the next retry returns false; the inspection script detects the
  // drift. Historical correction is handled out of band.
  await UploadReservationModel.updateOne(
    { _id: claimed._id, quotaApplyingAt: { $ne: null } },
    {
      $set: { quotaAppliedAt: new Date() },
      $unset: { quotaApplyingAt: "" },
    },
  );

  return true;
}

export async function releaseReservation(
  fileId: Types.ObjectId | string,
  reason: string,
): Promise<boolean> {
  const id = typeof fileId === "string" ? new Types.ObjectId(fileId) : fileId;

  // Phase 1: atomically move active → released. Capture which side
  // (reserved vs used) the bytes lived on so the release knows what to undo.
  let target = await UploadReservationModel.findOneAndUpdate(
    { fileId: id, status: "active" },
    {
      $set: {
        status: "released",
        releasedAt: new Date(),
        reason,
        quotaReleasedFrom: "active" as const,
      },
    },
    { new: true },
  ).lean();

  if (!target) {
    target = await UploadReservationModel.findOneAndUpdate(
      { fileId: id, status: "committed" },
      {
        $set: {
          status: "released",
          releasedAt: new Date(),
          reason,
          quotaReleasedFrom: "committed" as const,
        },
      },
      { new: true },
    ).lean();
  }

  if (!target) {
    // Already released, or a concurrent caller transitioned it. If quota
    // release has not completed, claim it below.
    target = await UploadReservationModel.findOne({
      fileId: id,
      status: "released",
      quotaReleasedAt: null,
    }).lean();
    if (!target) return false;
  }

  // Phase 2: claim quota release so concurrent retries cannot double-release.
  const claimed = await UploadReservationModel.findOneAndUpdate(
    {
      _id: target._id,
      status: "released",
      quotaReleasedAt: null,
      quotaReleasingAt: null,
    },
    { $set: { quotaReleasingAt: new Date() } },
    { new: true },
  ).lean();

  if (!claimed) return false;

  // Phase 3: apply the release delta on the correct counter.
  try {
    if (claimed.quotaReleasedFrom === "active") {
      await adjustQuota(claimed.userId, -claimed.bytes, 0);
    } else {
      await adjustQuota(claimed.userId, 0, -claimed.bytes);
    }
  } catch (err) {
    await UploadReservationModel.updateOne(
      { _id: claimed._id, quotaReleasingAt: { $ne: null } },
      { $unset: { quotaReleasingAt: "" } },
    ).catch(() => {});
    throw err;
  }

  await UploadReservationModel.updateOne(
    { _id: claimed._id, quotaReleasingAt: { $ne: null } },
    {
      $set: { quotaReleasedAt: new Date() },
      $unset: { quotaReleasingAt: "" },
    },
  );

  return true;
}

export async function releaseExpiredReservations(
  now = new Date(),
): Promise<number> {
  const expired = await UploadReservationModel.find({
    status: "active",
    expiresAt: { $lte: now },
  })
    .select({ fileId: 1 })
    .limit(500)
    .lean();

  let released = 0;

  for (const row of expired) {
    try {
      const didRelease = await releaseReservation(
        row.fileId,
        "reservation_timeout",
      );

      // Even when the release was a no-op (already handled by a previous
      // run or a concurrent sweeper), the FileDoc — if still pending —
      // must be failed so the draft retry path re-uploads with the original
      // blob instead of leaving a dangling pending record.
      await FileDocModel.updateOne(
        { _id: row.fileId, status: "pending" },
        {
          $set: {
            status: "failed",
            error: "Upload reservation expired",
          },
        },
      );

      if (didRelease) released++;
    } catch (err) {
      logger.warn(
        { err, fileId: String(row.fileId) },
        "release expired reservation failed",
      );
    }
  }

  return released;
}
