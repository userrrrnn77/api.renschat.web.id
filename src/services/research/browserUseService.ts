// src/services/research/browserUseService.ts
import { Types } from "mongoose";
import { BrowserUseJobModel } from "../../models/BrowserUseJob.js";

export interface BrowserUseJobView {
  id: string;
  userId: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  task: string;
  indexUrl: string;
  allowedDomains: string[];
  finalUrl?: string | null;
  passages: string[];
  usageTotalTokens?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  attempts: number;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
}

export interface BrowserUseClaim {
  id: string;
  userId: string;
  task: string;
  indexUrl: string;
  allowedDomains: string[];
  attempts: number;
}

export interface BrowserUseJobRepo {
  create(input: {
    userId: string;
    sessionId?: string;
    task: string;
    indexUrl: string;
    allowedDomains: string[];
  }): Promise<BrowserUseJobView>;
  findOwned(userId: string, id: string): Promise<BrowserUseJobView | null>;
  claimNext(workerId: string, leaseMs: number): Promise<BrowserUseClaim | null>;
  isCancelRequested(id: string): Promise<boolean>;
  requestStop(userId: string, id: string): Promise<BrowserUseJobView | null>;
  markSucceeded(
    id: string,
    result: {
      finalUrl: string;
      passages: string[];
      usageTotalTokens?: number;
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
  status: BrowserUseJobView["status"];
  task: string;
  indexUrl: string;
  allowedDomains: string[];
  finalUrl?: string | null;
  passages?: string[];
  usageTotalTokens?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  attempts: number;
  createdAt: Date;
  startedAt?: Date;
  finishedAt?: Date;
}): BrowserUseJobView {
  return {
    id: String(doc._id),
    userId: String(doc.userId),
    status: doc.status,
    task: doc.task,
    indexUrl: doc.indexUrl,
    allowedDomains: doc.allowedDomains,
    finalUrl: doc.finalUrl ?? null,
    passages: doc.passages ?? [],
    usageTotalTokens: doc.usageTotalTokens ?? null,
    errorCode: doc.errorCode ?? null,
    errorMessage: doc.errorMessage ?? null,
    attempts: doc.attempts,
    createdAt: doc.createdAt.toISOString(),
    startedAt: doc.startedAt ? doc.startedAt.toISOString() : null,
    finishedAt: doc.finishedAt ? doc.finishedAt.toISOString() : null,
  };
}

export const mongoBrowserUseRepo: BrowserUseJobRepo = {
  async create(input) {
    const doc = await BrowserUseJobModel.create({
      userId: new Types.ObjectId(input.userId),
      ...(input.sessionId
        ? { sessionId: new Types.ObjectId(input.sessionId) }
        : {}),
      task: input.task,
      indexUrl: input.indexUrl,
      allowedDomains: input.allowedDomains,
      status: "queued",
      attempts: 0,
      passages: [],
    });
    return toView(doc.toObject());
  },

  async findOwned(userId, id) {
    if (!Types.ObjectId.isValid(id)) return null;
    const doc = await BrowserUseJobModel.findOne({
      _id: new Types.ObjectId(id),
      userId: new Types.ObjectId(userId),
    }).lean();
    return doc ? toView(doc) : null;
  },

  async claimNext(workerId, leaseMs) {
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + leaseMs);
    const doc = await BrowserUseJobModel.findOneAndUpdate(
      {
        status: "queued",
        cancelRequestedAt: null,
      },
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
      task: doc.task,
      indexUrl: doc.indexUrl,
      allowedDomains: doc.allowedDomains,
      attempts: doc.attempts,
    };
  },

  async isCancelRequested(id) {
    if (!Types.ObjectId.isValid(id)) return false;
    const doc = await BrowserUseJobModel.findOne({
      _id: new Types.ObjectId(id),
      status: "running",
    })
      .select({ cancelRequestedAt: 1 })
      .lean();
    return Boolean(doc?.cancelRequestedAt);
  },

  async requestStop(userId, id) {
    if (!Types.ObjectId.isValid(id)) return null;
    const now = new Date();
    // Queued → langsung cancelled. Running → tandai cancelRequestedAt;
    // worker akan meng-abort child dan menutup job.
    const queued = await BrowserUseJobModel.findOneAndUpdate(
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

    await BrowserUseJobModel.updateOne(
      {
        _id: new Types.ObjectId(id),
        userId: new Types.ObjectId(userId),
        status: "running",
      },
      { $set: { cancelRequestedAt: now } },
    );
    const doc = await BrowserUseJobModel.findOne({
      _id: new Types.ObjectId(id),
      userId: new Types.ObjectId(userId),
    }).lean();
    return doc ? toView(doc) : null;
  },

  async markSucceeded(id, result) {
    const res = await BrowserUseJobModel.updateOne(
      { _id: new Types.ObjectId(id), status: "running" },
      {
        $set: {
          status: "succeeded",
          finalUrl: result.finalUrl,
          passages: result.passages,
          usageTotalTokens: result.usageTotalTokens ?? null,
          finishedAt: new Date(),
          errorCode: null,
          errorMessage: null,
        },
      },
    );
    return (res.modifiedCount ?? 0) > 0;
  },

  async markFailed(id, error) {
    const res = await BrowserUseJobModel.updateOne(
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
    const res = await BrowserUseJobModel.updateOne(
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
    await BrowserUseJobModel.updateOne(
      { _id: new Types.ObjectId(id) },
      { $set: { leaseOwner: null, leaseUntil: null } },
    );
  },

  async recoverStale(cutoff) {
    const res = await BrowserUseJobModel.updateMany(
      {
        status: "running",
        leaseUntil: { $lt: cutoff },
      },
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
