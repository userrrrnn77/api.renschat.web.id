// src/services/quota/tokenQuota.service.ts
import type { Types } from "mongoose";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { AppError } from "../../middleware/error.js";
import { TokenQuotaReservationModel } from "../../models/TokenQuotaReservation.js";
import { TokenQuotaDayModel } from "../../models/TokenQuotaDay.js";
import type { usageSummary } from "../llm/turnUsage.js";

type Summary = ReturnType<typeof usageSummary>;

export interface TokenQuotaReservation {
  runId: Types.ObjectId;
  userId: Types.ObjectId;
  dayUTC: string;
  reservedTokens: number;
}

function utcDayKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function dayExpiry(dayUTC: string): Date {
  const end = new Date(`${dayUTC}T00:00:00.000Z`);
  end.setUTCDate(end.getUTCDate() + env.TOKEN_QUOTA_DAY_RETENTION_DAYS);
  return end;
}

function isDupKey(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: number }).code === 11000
  );
}

/**
 * Reservasi atomik sebelum panggilan berbiaya.
 * Urutan:
 *   1) Insert reservasi (unique runId) — idempotent lewat duplicate-key.
 *   2) Atomic `findOneAndUpdate` counter harian dengan guard `$expr`
 *      sehingga `reserved + settled + amount <= limit`. Gagal → release
 *      reservasi dan lempar `TOKEN_QUOTA_EXCEEDED` (HTTP 429).
 */
export async function reserveTokenQuota(input: {
  userId: Types.ObjectId;
  runId: Types.ObjectId;
}): Promise<TokenQuotaReservation | null> {
  if (!env.TOKEN_QUOTA_ENABLED) return null;

  const dayUTC = utcDayKey();
  const amount = env.TOKEN_QUOTA_RESERVE_TOKENS;
  const limit = env.TOKEN_QUOTA_DAILY_LIMIT;

  // Pastikan dokumen hari ada. Limit disimpan sekali saat pembuatan.
  await TokenQuotaDayModel.updateOne(
    { userId: input.userId, dayUTC },
    {
      $setOnInsert: {
        userId: input.userId,
        dayUTC,
        reserved: 0,
        settled: 0,
        limit,
        expiresAt: dayExpiry(dayUTC),
      },
    },
    { upsert: true },
  );

  // Langkah 1: reservasi idempoten via runId.
  let created = false;
  try {
    await TokenQuotaReservationModel.create({
      runId: input.runId,
      userId: input.userId,
      dayUTC,
      reservedTokens: amount,
      status: "reserved",
      expiresAt: new Date(Date.now() + env.TOKEN_QUOTA_RESERVATION_TTL_MS),
    });
    created = true;
  } catch (err) {
    if (!isDupKey(err)) throw err;
  }

  if (!created) {
    // Retry idempoten dengan runId sama.
    const existing = await TokenQuotaReservationModel.findOne({
      runId: input.runId,
    }).lean();
    if (!existing) throw new Error("TOKEN_QUOTA_RESERVATION_VANISHED");
    if (existing.status === "expired") {
      // Reservasi sudah dilepas oleh recovery; turn harus dibuat ulang.
      throw new AppError(
        "TOKEN_QUOTA_RESERVATION_EXPIRED",
        409,
        "Reservasi kuota untuk turn ini sudah kedaluwarsa. Kirim pesan baru.",
      );
    }
    return {
      runId: existing.runId,
      userId: existing.userId,
      dayUTC: existing.dayUTC,
      reservedTokens: existing.reservedTokens,
    };
  }

  // Langkah 2: atomic reserve di counter harian.
  const day = await TokenQuotaDayModel.findOneAndUpdate(
    {
      userId: input.userId,
      dayUTC,
      $expr: {
        $lte: [{ $add: ["$reserved", "$settled", amount] }, "$limit"],
      },
    },
    { $inc: { reserved: amount } },
    { new: true },
  );

  if (!day) {
    // Over limit: release reservasi.
    await TokenQuotaReservationModel.updateOne(
      { runId: input.runId, status: "reserved" },
      {
        $set: {
          status: "expired",
          settledTokens: 0,
          settledAt: new Date(),
        },
      },
    );
    const current = await TokenQuotaDayModel.findOne({
      userId: input.userId,
      dayUTC,
    }).lean();
    const used = (current?.reserved ?? 0) + (current?.settled ?? 0);
    throw AppError.tokenQuotaExceeded(
      `Kuota token harian habis: ${used}/${limit} token. Coba lagi setelah pergantian hari UTC (${dayUTC}).`,
      { dayUTC, limit, used },
    );
  }

  return {
    runId: input.runId,
    userId: input.userId,
    dayUTC,
    reservedTokens: amount,
  };
}

/**
 * Settlement aktual tepat sekali.
 * - `reportedTokens` dipakai bila semua call melaporkan usage; jika
 *   tidak, dipakai `reportedTokens + estimatedTokens` (partial).
 * - Idempotent: klaim `status:"reserved" → "settled"` di reservasi,
 *   lalu klaim `appliedAt:null` sebelum mendebit counter. Aman dari
 *   double-call (finally + recovery) dan dari restart.
 */
export async function settleTokenQuota(input: {
  reservation: TokenQuotaReservation | null;
  summary: Summary;
}): Promise<void> {
  if (!env.TOKEN_QUOTA_ENABLED || !input.reservation) return;

  const { summary } = input;
  const actual =
    summary.tokenSource === "reported"
      ? summary.reportedTokens
      : summary.reportedTokens + summary.estimatedTokens;

  const claimed = await TokenQuotaReservationModel.findOneAndUpdate(
    { runId: input.reservation.runId, status: "reserved" },
    {
      $set: {
        status: "settled",
        settledTokens: actual,
        settledAt: new Date(),
      },
    },
    { new: true },
  );
  if (!claimed) return; // sudah pernah settled

  const applied = await TokenQuotaReservationModel.findOneAndUpdate(
    { _id: claimed._id, appliedAt: null },
    { $set: { appliedAt: new Date() } },
    { new: true },
  );
  if (!applied) return;

  await TokenQuotaDayModel.updateOne(
    { userId: claimed.userId, dayUTC: claimed.dayUTC },
    { $inc: { reserved: -claimed.reservedTokens, settled: actual } },
  );

  logger.debug(
    {
      metric: "token.quota.settled.v1",
      runId: String(claimed.runId),
      dayUTC: claimed.dayUTC,
      reservedTokens: claimed.reservedTokens,
      actualTokens: actual,
    },
    "token quota settled",
  );
}

/**
 * Sapu reservasi orphan (worker restart / crash tengah turn):
 * - status="reserved" > TTL  → expire, kembalikan reserved.
 * - status settled/expired dengan `appliedAt=null` → apply ulang.
 * Idempotent karena tiap langkah memakai compare-and-swap.
 */
export async function recoverOrphanReservations(): Promise<{
  expired: number;
  applied: number;
}> {
  if (!env.TOKEN_QUOTA_ENABLED) return { expired: 0, applied: 0 };

  const now = new Date();
  const threshold = new Date(
    now.getTime() - env.TOKEN_QUOTA_RESERVATION_TTL_MS,
  );
  let expired = 0;
  let applied = 0;

  const stale = await TokenQuotaReservationModel.find({
    status: "reserved",
    createdAt: { $lt: threshold },
  })
    .limit(100)
    .lean();

  for (const r of stale) {
    const claimed = await TokenQuotaReservationModel.findOneAndUpdate(
      { _id: r._id, status: "reserved" },
      {
        $set: {
          status: "expired",
          settledTokens: 0,
          settledAt: now,
        },
      },
      { new: true },
    );
    if (!claimed) continue;
    const marked = await TokenQuotaReservationModel.findOneAndUpdate(
      { _id: r._id, appliedAt: null },
      { $set: { appliedAt: now } },
      { new: true },
    );
    if (!marked) continue;
    await TokenQuotaDayModel.updateOne(
      { userId: r.userId, dayUTC: r.dayUTC },
      { $inc: { reserved: -r.reservedTokens, settled: 0 } },
    );
    expired += 1;
  }

  const pending = await TokenQuotaReservationModel.find({
    status: { $in: ["settled", "expired"] },
    appliedAt: null,
    settledAt: { $lt: threshold },
  })
    .limit(100)
    .lean();

  for (const r of pending) {
    const claimed = await TokenQuotaReservationModel.findOneAndUpdate(
      { _id: r._id, appliedAt: null },
      { $set: { appliedAt: now } },
      { new: true },
    );
    if (!claimed) continue;
    await TokenQuotaDayModel.updateOne(
      { userId: r.userId, dayUTC: r.dayUTC },
      {
        $inc: {
          reserved: -r.reservedTokens,
          settled: r.settledTokens ?? 0,
        },
      },
    );
    applied += 1;
  }

  if (expired + applied > 0) {
    logger.info(
      { metric: "token.quota.recovery.v1", expired, applied },
      "token quota orphan recovery",
    );
  }
  return { expired, applied };
}

export async function getTokenQuotaStatus(input: {
  userId: Types.ObjectId;
  dayUTC?: string;
}): Promise<{
  dayUTC: string;
  limit: number;
  reserved: number;
  settled: number;
}> {
  const dayUTC = input.dayUTC ?? utcDayKey();
  const doc = await TokenQuotaDayModel.findOne({
    userId: input.userId,
    dayUTC,
  }).lean();
  return {
    dayUTC,
    limit: doc?.limit ?? env.TOKEN_QUOTA_DAILY_LIMIT,
    reserved: doc?.reserved ?? 0,
    settled: doc?.settled ?? 0,
  };
}
