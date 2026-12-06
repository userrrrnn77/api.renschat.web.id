// src/services/research/skyvernService.ts
import { Types } from "mongoose";
import { SkyvernJobModel } from "../../models/SkyvernJob.js";

export interface SkyvernJobView {
  id: string;
  userId: string;
  workflowId: string;
  period: string;
  requestId: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  refresh: boolean;
  runId: string | null;
  finalUrl: string | null;
  passages: string[];
  sources: string[];
  output: Record<string, unknown> | null;
  errorCode: string | null;
  errorMessage: string | null;
  attempts: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface SkyvernClaim {
  id: string;
  userId: string;
  workflowId: string;
  period: string;
  requestId: string;
  refresh: boolean;
  attempts: number;
  runId: string | null;
}

export interface CreateSkyvernJobInput {
  userId: string;
  sessionId?: string;
  workflowId: string;
  period: string;
  requestId: string;
  refresh: boolean;
}

export interface SkyvernJobRepo {
  createOrReuse(input: CreateSkyvernJobInput): Promise<{
    job: SkyvernJobView;
    reused: boolean;
  }>;
  findOwned(userId: string, id: string): Promise<SkyvernJobView | null>;
  claimNext(workerId: string, leaseMs: number): Promise<SkyvernClaim | null>;
  isCancelRequested(id: string): Promise<boolean>;
  setRunId(id: string, runId: string): Promise<void>;
  requestStop(userId: string, id: string): Promise<SkyvernJobView | null>;
  markSucceeded(
    id: string,
    result: {
      runId: string;
      finalUrl: string;
      passages: string[];
      sources: string[];
      output: Record<string, unknown>;
    },
  ): Promise<boolean>;
  markFailed(
    id: string,
    error: { code: string; message: string },
  ): Promise<boolean>;
  markCancelled(id: string): Promise<boolean>;
  release(id: string): Promise<void>;
  recoverStale(cutoff: Date): Promise<number>;
}

function toView(doc: {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  workflowId: string;
  period: string;
  requestId: string;
  status: SkyvernJobView["status"];
  refresh: boolean;
  runId?: string | null;
  finalUrl?: string | null;
  passages?: string[];
  sources?: string[];
  output?: Record<string, unknown> | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  attempts: number;
  createdAt: Date;
  startedAt?: Date;
  finishedAt?: Date;
}): SkyvernJobView {
  return {
    id: String(doc._id),
    userId: String(doc.userId),
    workflowId: doc.workflowId,
    period: doc.period,
    requestId: doc.requestId,
    status: doc.status,
    refresh: doc.refresh,
    runId: doc.runId ?? null,
    finalUrl: doc.finalUrl ?? null,
    passages: doc.passages ?? [],
    sources: doc.sources ?? [],
    output: doc.output ?? null,
    errorCode: doc.errorCode ?? null,
    errorMessage: doc.errorMessage ?? null,
    attempts: doc.attempts,
    createdAt: doc.createdAt.toISOString(),
    startedAt: doc.startedAt ? doc.startedAt.toISOString() : null,
    finishedAt: doc.finishedAt ? doc.finishedAt.toISOString() : null,
  };
}

export const mongoSkyvernRepo: SkyvernJobRepo = {
  async createOrReuse(input) {
    // Cek dulu; jika requestId sama dan bukan refresh, kembalikan yang ada.
    // Tidak memakai upsert karena `refresh` sengaja memakai requestId baru.
    if (!input.refresh) {
      const existing = await SkyvernJobModel.findOne({
        userId: new Types.ObjectId(input.userId),
        workflowId: input.workflowId,
        period: input.period,
        requestId: input.requestId,
      }).lean();
      if (existing) return { job: toView(existing), reused: true };
    }
    const doc = await SkyvernJobModel.create({
      userId: new Types.ObjectId(input.userId),
      ...(input.sessionId
        ? { sessionId: new Types.ObjectId(input.sessionId) }
        : {}),
      workflowId: input.workflowId,
      period: input.period,
      requestId: input.requestId,
      refresh: input.refresh,
      status: "queued",
      attempts: 0,
      passages: [],
      sources: [],
    });
    return { job: toView(doc.toObject()), reused: false };
  },

  async findOwned(userId, id) {
    if (!Types.ObjectId.isValid(id)) return null;
    const doc = await SkyvernJobModel.findOne({
      _id: new Types.ObjectId(id),
      userId: new Types.ObjectId(userId),
    }).lean();
    return doc ? toView(doc) : null;
  },

  async claimNext(workerId, leaseMs) {
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + leaseMs);
    const doc = await SkyvernJobModel.findOneAndUpdate(
      { status: "queued", cancelRequestedAt: null },
      {
        $set: {
          status: "running",
          leaseOwner: workerId,
          leaseUntil,
          startedAt: now,
        },
        $inc: { attempts: 1 },
      },
      { sort: { createdAt: 1 }, returnDocument: "after", new: true },
    ).lean();
    if (!doc) return null;
    return {
      id: String(doc._id),
      userId: String(doc.userId),
      workflowId: doc.workflowId,
      period: doc.period,
      requestId: doc.requestId,
      refresh: doc.refresh,
      attempts: doc.attempts,
      runId: doc.runId ?? null,
    };
  },

  async isCancelRequested(id) {
    if (!Types.ObjectId.isValid(id)) return false;
    const doc = await SkyvernJobModel.findOne({
      _id: new Types.ObjectId(id),
      status: "running",
    })
      .select({ cancelRequestedAt: 1 })
      .lean();
    return Boolean(doc?.cancelRequestedAt);
  },

  async setRunId(id, runId) {
    await SkyvernJobModel.updateOne(
      { _id: new Types.ObjectId(id) },
      { $set: { runId } },
    );
  },

  async requestStop(userId, id) {
    if (!Types.ObjectId.isValid(id)) return null;
    const now = new Date();
    const queued = await SkyvernJobModel.findOneAndUpdate(
      {
        _id: new Types.ObjectId(id),
        userId: new Types.ObjectId(userId),
        status: "queued",
      },
      {
        $set: {
          status: "cancelled",
          cancelRequestedAt: now,
          finishedAt: now,
          errorCode: "CANCELLED_BY_USER",
        },
      },
      { returnDocument: "after", new: true },
    ).lean();
    if (queued) return toView(queued);

    await SkyvernJobModel.updateOne(
      {
        _id: new Types.ObjectId(id),
        userId: new Types.ObjectId(userId),
        status: "running",
      },
      { $set: { cancelRequestedAt: now } },
    );
    const doc = await SkyvernJobModel.findOne({
      _id: new Types.ObjectId(id),
      userId: new Types.ObjectId(userId),
    }).lean();
    return doc ? toView(doc) : null;
  },

  async markSucceeded(id, result) {
    const res = await SkyvernJobModel.updateOne(
      { _id: new Types.ObjectId(id), status: "running" },
      {
        $set: {
          status: "succeeded",
          runId: result.runId,
          finalUrl: result.finalUrl,
          passages: result.passages,
          sources: result.sources,
          output: result.output,
          finishedAt: new Date(),
          errorCode: null,
          errorMessage: null,
        },
      },
    );
    return (res.modifiedCount ?? 0) > 0;
  },

  async markFailed(id, error) {
    const res = await SkyvernJobModel.updateOne(
      { _id: new Types.ObjectId(id), status: "running" },
      {
        $set: {
          status: "failed",
          errorCode: error.code,
          errorMessage: error.message,
          finishedAt: new Date(),
        },
      },
    );
    return (res.modifiedCount ?? 0) > 0;
  },

  async markCancelled(id) {
    const res = await SkyvernJobModel.updateOne(
      { _id: new Types.ObjectId(id), status: "running" },
      {
        $set: {
          status: "cancelled",
          errorCode: "CANCELLED_BY_USER",
          finishedAt: new Date(),
        },
      },
    );
    return (res.modifiedCount ?? 0) > 0;
  },

  async release(id) {
    await SkyvernJobModel.updateOne(
      { _id: new Types.ObjectId(id) },
      { $set: { leaseOwner: null, leaseUntil: null } },
    );
  },

  async recoverStale(cutoff) {
    const res = await SkyvernJobModel.updateMany(
      { status: "running", leaseUntil: { $lt: cutoff } },
      {
        $set: {
          status: "failed",
          errorCode: "WORKER_RESTART",
          errorMessage:
            "Worker berhenti sebelum job selesai; job tidak diulang otomatis.",
          finishedAt: new Date(),
          leaseOwner: null,
          leaseUntil: null,
        },
      },
    );
    return res.modifiedCount ?? 0;
  },
};
