// src/services/usage.service.ts
import { Types } from "mongoose";
import { MessageModel } from "../models/Message.js";
import { GenerationJobModel } from "../models/GenerationJob.js";
import { UserModel } from "../models/User.js";
import { env } from "../config/env.js";
import { TurnUsageModel } from "../models/TurnUsage.js";

export interface DailyUsage {
  day: string; // YYYY-MM-DD di timezone user
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  images: number;
  videos: number;
  requests: number;
}

export interface UsageTotal {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  images: number;
  videos: number;
  requests: number;
}

export interface UsageReport {
  timezone: string;
  month: string; // YYYY-MM
  windowDays: number;
  total: UsageTotal;
  daily: DailyUsage[];
}

const WINDOW_DAYS = 30;

async function getUserTimezone(userId: Types.ObjectId): Promise<string> {
  const user = await UserModel.findById(userId).select({ timezone: 1 }).lean();
  return user?.timezone ?? env.DEFAULT_TIMEZONE;
}

function currentMonthInTz(tz: string): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: tz }).slice(0, 7);
}

function lastNDaysInTz(tz: string, n: number): string[] {
  const out: string[] = [];
  const now = Date.now();
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(now - i * 24 * 60 * 60 * 1000);
    out.push(d.toLocaleDateString("en-CA", { timeZone: tz }));
  }
  return out;
}

/**
 * Bangun laporan penggunaan user (Phase 6). Sumber data:
 * - Token & request: `MessageModel` role=assistant, field `usage`.
 * - Media: `GenerationJobModel` status=succeeded, field `kind`.
 * Timezone grouping mengikuti `user.timezone`, fallback `env.DEFAULT_TIMEZONE`.
 */
export async function buildUsageReport(
  userId: Types.ObjectId,
): Promise<UsageReport> {
  const timezone = await getUserTimezone(userId);
  const month = currentMonthInTz(timezone);
  const days = lastNDaysInTz(timezone, WINDOW_DAYS);

  const usageAgg = await MessageModel.aggregate<{
    _id: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    requests: number;
  }>([
    {
      $match: {
        userId,
        role: "assistant",
      },
    },
    {
      $addFields: {
        day: {
          $dateToString: {
            format: "%Y-%m-%d",
            date: "$createdAt",
            timezone,
          },
        },
      },
    },
    {
      $match: {
        day: { $regex: `^${month}-` },
      },
    },
    {
      $group: {
        _id: "$day",
        promptTokens: { $sum: { $ifNull: ["$usage.prompt_tokens", 0] } },
        completionTokens: {
          $sum: { $ifNull: ["$usage.completion_tokens", 0] },
        },
        totalTokens: { $sum: { $ifNull: ["$usage.total_tokens", 0] } },
        requests: { $sum: 1 },
      },
    },
  ]);

  const jobAgg = await GenerationJobModel.aggregate<{
    _id: { day: string; kind: "image" | "video" };
    count: number;
  }>([
    {
      $match: {
        userId,
        status: "succeeded",
      },
    },
    {
      $addFields: {
        day: {
          $dateToString: {
            format: "%Y-%m-%d",
            date: { $ifNull: ["$finishedAt", "$queuedAt"] },
            timezone,
          },
        },
      },
    },
    {
      $match: {
        day: { $regex: `^${month}-` },
      },
    },
    {
      $group: {
        _id: { day: "$day", kind: "$kind" },
        count: { $sum: 1 },
      },
    },
  ]);

  const byDay = new Map<string, DailyUsage>();
  for (const d of days) {
    byDay.set(d, {
      day: d,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      images: 0,
      videos: 0,
      requests: 0,
    });
  }

  for (const row of usageAgg) {
    const cur = byDay.get(row._id);
    if (!cur) continue;
    cur.promptTokens = row.promptTokens;
    cur.completionTokens = row.completionTokens;
    cur.totalTokens = row.totalTokens;
    cur.requests = row.requests;
  }

  for (const row of jobAgg) {
    const cur = byDay.get(row._id.day);
    if (!cur) continue;
    if (row._id.kind === "image") cur.images = row.count;
    else cur.videos = row.count;
  }

  const daily = days.map((d) => byDay.get(d)!);

  const total: UsageTotal = daily.reduce(
    (acc, d) => {
      acc.promptTokens += d.promptTokens;
      acc.completionTokens += d.completionTokens;
      acc.totalTokens += d.totalTokens;
      acc.images += d.images;
      acc.videos += d.videos;
      acc.requests += d.requests;
      return acc;
    },
    {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      images: 0,
      videos: 0,
      requests: 0,
    },
  );

  return { timezone, month, windowDays: WINDOW_DAYS, total, daily };
}

export interface CostTotals {
  turns: number;
  modelCalls: number;
  unreportedCalls: number;
  /** null = tidak ada turn yang melaporkan usage (bukan nol). */
  reportedTokens: number | null;
  estimatedTokens: number;
  /** null = biaya tidak diketahui untuk semua turn pada periode ini. */
  estimatedUsd: number | null;
  unpricedTurns: number;
}

export interface DailyCost extends CostTotals {
  day: string;
}

export interface CostReport {
  timezone: string;
  windowDays: number;
  currency: "USD";
  basis: "estimate";
  total: CostTotals;
  daily: DailyCost[];
}

interface CostRow {
  _id: string;
  turns: number;
  modelCalls: number;
  unreportedCalls: number;
  reportedTokens: number;
  reportedTurns: number;
  estimatedTokens: number;
  knownUsd: number;
  pricedTurns: number;
  unpricedTurns: number;
}

function toTotals(r: Omit<CostRow, "_id">): CostTotals {
  return {
    turns: r.turns,
    modelCalls: r.modelCalls,
    unreportedCalls: r.unreportedCalls,
    reportedTokens:
      r.turns === 0 ? 0 : r.reportedTurns > 0 ? r.reportedTokens : null,
    estimatedTokens: r.estimatedTokens,
    estimatedUsd: r.turns === 0 ? 0 : r.pricedTurns > 0 ? r.knownUsd : null,
    unpricedTurns: r.unpricedTurns,
  };
}

/**
 * Rollup biaya harian milik user yang sedang login (userId dari auth).
 * Biaya tak diketahui tetap null; tidak pernah dikonversi menjadi 0.
 */
export async function buildCostReport(
  userId: Types.ObjectId,
): Promise<CostReport> {
  const timezone = await getUserTimezone(userId);
  const days = lastNDaysInTz(timezone, WINDOW_DAYS);
  const since = new Date(Date.now() - (WINDOW_DAYS + 1) * 24 * 60 * 60 * 1000);

  const rows = await TurnUsageModel.aggregate<CostRow>([
    { $match: { userId, at: { $gte: since } } },
    {
      $addFields: {
        day: {
          $dateToString: { format: "%Y-%m-%d", date: "$at", timezone },
        },
      },
    },
    {
      $group: {
        _id: "$day",
        turns: { $sum: 1 },
        modelCalls: { $sum: "$modelCalls" },
        unreportedCalls: { $sum: "$unreportedCalls" },
        reportedTokens: { $sum: "$reportedTokens" },
        reportedTurns: {
          $sum: { $cond: [{ $isNumber: "$reportedTokens" }, 1, 0] },
        },
        estimatedTokens: { $sum: "$estimatedTokens" },
        knownUsd: { $sum: "$estimatedUsd" },
        pricedTurns: {
          $sum: { $cond: [{ $isNumber: "$estimatedUsd" }, 1, 0] },
        },
        unpricedTurns: {
          $sum: { $cond: [{ $isNumber: "$estimatedUsd" }, 0, 1] },
        },
      },
    },
  ]);

  const byDay = new Map(rows.map((r) => [r._id, r]));
  const empty: Omit<CostRow, "_id"> = {
    turns: 0,
    modelCalls: 0,
    unreportedCalls: 0,
    reportedTokens: 0,
    reportedTurns: 0,
    estimatedTokens: 0,
    knownUsd: 0,
    pricedTurns: 0,
    unpricedTurns: 0,
  };

  const acc = { ...empty };
  const daily: DailyCost[] = days.map((day) => {
    const row = byDay.get(day) ?? empty;
    acc.turns += row.turns;
    acc.modelCalls += row.modelCalls;
    acc.unreportedCalls += row.unreportedCalls;
    acc.reportedTokens += row.reportedTokens;
    acc.reportedTurns += row.reportedTurns;
    acc.estimatedTokens += row.estimatedTokens;
    acc.knownUsd += row.knownUsd;
    acc.pricedTurns += row.pricedTurns;
    acc.unpricedTurns += row.unpricedTurns;
    return { day, ...toTotals(row) };
  });

  return {
    timezone,
    windowDays: WINDOW_DAYS,
    currency: "USD",
    basis: "estimate",
    total: toTotals(acc),
    daily,
  };
}
