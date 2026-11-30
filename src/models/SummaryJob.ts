// src/models/SummaryJob.ts
import mongoose, { Schema, Types, type Model } from "mongoose";

export type SummaryJobStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface ISummaryJobError {
  code: string;
  message: string;
}

export interface ISummaryJob {
  sessionId: Types.ObjectId;
  status: SummaryJobStatus;
  attempts: number;
  maxAttempts: number;
  leaseOwner?: string | null;
  leaseUntil?: Date | null;
  heartbeatAt?: Date | null;
  nextAttemptAt?: Date | null;
  cancelRequestedAt?: Date | null;
  cancelledAt?: Date | null;
  lastErrorCode?: string | null;
  lastErrorClass?: "permanent" | "transient" | null;
  error?: ISummaryJobError;
  queuedAt: Date;
  startedAt?: Date;
  finishedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const errorSchema = new Schema<ISummaryJobError>(
  {
    code: { type: String, required: true },
    message: { type: String, required: true },
  },
  { _id: false },
);

const summaryJobSchema = new Schema<ISummaryJob>(
  {
    sessionId: { type: Types.ObjectId, ref: "Session", required: true },
    status: {
      type: String,
      enum: ["queued", "running", "succeeded", "failed", "cancelled"],
      default: "queued",
    },
    attempts: { type: Number, default: 0, min: 0 },
    maxAttempts: { type: Number, default: 3, min: 1 },
    leaseOwner: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
    heartbeatAt: { type: Date, default: null },
    nextAttemptAt: { type: Date, default: null },
    cancelRequestedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    lastErrorCode: { type: String, default: null },
    lastErrorClass: {
      type: String,
      enum: ["permanent", "transient"],
      default: null,
    },
    error: { type: errorSchema, default: undefined },
    queuedAt: { type: Date, required: true },
    startedAt: { type: Date, default: undefined },
    finishedAt: { type: Date, default: undefined },
  },
  { timestamps: true },
);

summaryJobSchema.index({ status: 1, queuedAt: 1 });
summaryJobSchema.index({ status: 1, leaseUntil: 1 });
summaryJobSchema.index({ status: 1, nextAttemptAt: 1 });
summaryJobSchema.index(
  { sessionId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ["queued", "running"] } },
  },
);

export const SummaryJobModel: Model<ISummaryJob> =
  (mongoose.models.SummaryJob as Model<ISummaryJob>) ??
  mongoose.model<ISummaryJob>("SummaryJob", summaryJobSchema);
