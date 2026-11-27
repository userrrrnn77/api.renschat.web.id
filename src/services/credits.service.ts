// src/services/credits.service.ts
import { Types } from "mongoose";
import { UserModel } from "../models/User.js";
import {
  CreditLedgerModel,
  type ICreditLedgerDelta,
  type CreditLedgerReason,
  type CreditLedgerRefType,
} from "../models/CreditLedger.js";
import { GenerationJobModel } from "../models/GenerationJob.js";

/** Jenis kredit yang bisa dikonsumsi/refund (§6.1). */
export type CreditKey = "imageFlux3" | "videoCosmos";

const CREDIT_PATH: Record<CreditKey, string> = {
  imageFlux3: "credits.imageFlux3",
  videoCosmos: "credits.videoCosmos",
};

export interface CreditCost {
  imageFlux3: number;
  videoCosmos: number;
}

/**
 * Konsumsi tepat 1 kredit secara atomik (§11.2 langkah 5, §12.2).
 * Kondisi `credits.X > 0` di dalam filter membuat 20 request paralel saat
 * saldo 1 hanya menghasilkan 1 keberhasilan. `refJobId` = GenerationJob yang
 * menanggung biaya (untuk CreditLedger). Return false = saldo habis.
 */
const RECENT_OPS_CAP = 1024;

interface EnsureArgs {
  userId: Types.ObjectId;
  entries: Array<{ path: string; delta: number }>;
  ledgerDelta: ICreditLedgerDelta;
  reason: CreditLedgerReason;
  refType: CreditLedgerRefType;
  refId: string;
}

function isDuplicateKeyError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: number }).code;
  return code === 11000 || code === 11001;
}

/**
 * Phase 10: state machine idempoten untuk satu operasi kredit.
 * Urutan: reserve -> applying -> applied | failed. Idempotensi final
 * dijamin oleh guard `recentCreditOps: { $ne: opId }` pada dokumen User,
 * dipasangkan dengan `$inc` yang diterapkan bersamaan dalam satu
 * findOneAndUpdate atomik. Retry crash-safe; tanpa transaksi.
 */
async function applyOperation(
  opId: string,
  args: EnsureArgs,
): Promise<boolean> {
  let op = await CreditLedgerModel.findOne({ operationId: opId }).lean();
  if (!op) {
    try {
      await CreditLedgerModel.create({
        userId: args.userId,
        operationId: opId,
        status: "reserved",
        path: args.entries.length === 1 ? args.entries[0]!.path : undefined,
        amount: args.entries.length === 1 ? args.entries[0]!.delta : undefined,
        delta: args.ledgerDelta,
        reason: args.reason,
        refType: args.refType,
        refId: args.refId,
      });
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
    }
    op = await CreditLedgerModel.findOne({ operationId: opId }).lean();
    if (!op) return false;
  }

  if (op.status === "applied") return true;
  if (op.status === "failed") return false;

  const markerExists = await UserModel.exists({
    _id: args.userId,
    recentCreditOps: opId,
  });
  if (markerExists) {
    await CreditLedgerModel.updateOne(
      { _id: op._id, status: { $ne: "applied" } },
      { $set: { status: "applied", appliedAt: new Date() } },
    );
    return true;
  }

  if (op.status === "reserved") {
    const claimed = await CreditLedgerModel.findOneAndUpdate(
      { _id: op._id, status: "reserved" },
      { $set: { status: "applying", claimedAt: new Date() } },
      { returnDocument: "after" },
    ).lean();
    if (claimed) {
      op = claimed;
    } else {
      const fresh = await CreditLedgerModel.findById(op._id).lean();
      if (!fresh) return false;
      if (fresh.status === "applied") return true;
      if (fresh.status === "failed") return false;
      op = fresh;
    }
  }

  const inc: Record<string, number> = {};
  const guards: Record<string, unknown> = {
    _id: args.userId,
    recentCreditOps: { $ne: opId },
  };
  for (const e of args.entries) {
    inc[e.path] = e.delta;
    if (e.delta < 0) {
      guards[e.path] = { $gte: -e.delta };
    }
  }

  const updated = await UserModel.findOneAndUpdate(
    guards,
    {
      $inc: inc,
      $push: {
        recentCreditOps: {
          $each: [opId],
          $slice: -RECENT_OPS_CAP,
        },
      },
    },
    { returnDocument: "after" },
  ).lean();

  if (updated) {
    await CreditLedgerModel.updateOne(
      { _id: op._id },
      { $set: { status: "applied", appliedAt: new Date() } },
    );
    return true;
  }

  const nowMarker = await UserModel.exists({
    _id: args.userId,
    recentCreditOps: opId,
  });
  if (nowMarker) {
    await CreditLedgerModel.updateOne(
      { _id: op._id, status: { $ne: "applied" } },
      { $set: { status: "applied", appliedAt: new Date() } },
    );
    return true;
  }

  await CreditLedgerModel.updateOne(
    { _id: op._id, status: "applying" },
    { $set: { status: "failed", failedAt: new Date() } },
  );
  return false;
}

export function buildConsumeOperationId(
  refJobId: string,
  key: CreditKey,
): string {
  return `consume:${refJobId}:${key}`;
}

export function buildRefundOperationId(jobId: string): string {
  return `refund:${jobId}`;
}

export async function consumeCredit(
  userId: Types.ObjectId,
  key: CreditKey,
  refJobId: string,
  operationId?: string,
): Promise<boolean> {
  const opId = operationId ?? buildConsumeOperationId(refJobId, key);
  return applyOperation(opId, {
    userId,
    entries: [{ path: CREDIT_PATH[key], delta: -1 }],
    ledgerDelta: {
      imageFlux3: key === "imageFlux3" ? -1 : 0,
      videoCosmos: key === "videoCosmos" ? -1 : 0,
    },
    reason: "consume",
    refType: "job",
    refId: refJobId,
  });
}

/**
 * Refund kredit idempotent (§7.8: semua error generate mengembalikan
 * kredit). Idempotensi dijaga oleh flag `GenerationJob.refunded`: update
 * kondisional `refunded: false → true` hanya boleh menang satu kali; jika
 * race, pemanggil kedua mendapat modifiedCount 0 dan berhenti.
 */
export async function refundJobCredits(job: {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  creditCost: CreditCost;
}): Promise<void> {
  const delta = {
    imageFlux3: job.creditCost.imageFlux3,
    videoCosmos: job.creditCost.videoCosmos,
  };
  if (delta.imageFlux3 === 0 && delta.videoCosmos === 0) return;

  const entries: Array<{ path: string; delta: number }> = [];
  if (delta.imageFlux3 > 0) {
    entries.push({ path: CREDIT_PATH.imageFlux3, delta: delta.imageFlux3 });
  }
  if (delta.videoCosmos > 0) {
    entries.push({ path: CREDIT_PATH.videoCosmos, delta: delta.videoCosmos });
  }

  const opId = buildRefundOperationId(job._id.toString());
  const applied = await applyOperation(opId, {
    userId: job.userId,
    entries,
    ledgerDelta: delta,
    reason: "refund",
    refType: "job",
    refId: job._id.toString(),
  });
  if (!applied) return;

  // Marker kompatibilitas lama: konsumen lama membaca `refunded`.
  await GenerationJobModel.updateOne(
    { _id: job._id, refunded: false },
    { $set: { refunded: true } },
  );
}

/** Saldo kredit terkini untuk payload entitlements (§7.2). */
export async function getCreditBalance(
  userId: Types.ObjectId,
): Promise<CreditCost> {
  const user = await UserModel.findById(userId).select({ credits: 1 }).lean();
  return {
    imageFlux3: user?.credits?.imageFlux3 ?? 0,
    videoCosmos: user?.credits?.videoCosmos ?? 0,
  };
}
