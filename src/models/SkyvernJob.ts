// src/models/SkyvernJob.ts
import mongoose, { Schema, Types, type Model } from "mongoose";

export type SkyvernJobStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface ISkyvernJob {
  userId: Types.ObjectId;
  sessionId?: Types.ObjectId;
  workflowId: string;
  /** Periode yang diminta, mis. "2025-04" atau "Q1-2025". */
  period: string;
  /** Client-provided idempotency key (user + workflow + period + request). */
  requestId: string;
  refresh: boolean;
  status: SkyvernJobStatus;
  leaseOwner?: string | null;
  leaseUntil?: Date | null;
  cancelRequestedAt?: Date | null;
  attempts: number;
  runId?: string | null;
  finalUrl?: string | null;
  passages: string[];
  sources: string[];
  output?: Record<string, unknown> | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  startedAt?: Date;
  finishedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const skyvernJobSchema = new Schema<ISkyvernJob>(
  {
    userId: { type: Types.ObjectId, ref: "User", required: true },
    sessionId: { type: Types.ObjectId, ref: "Session", default: undefined },
    workflowId: { type: String, required: true },
    period: { type: String, required: true },
    requestId: { type: String, required: true },
    refresh: { type: Boolean, default: false },
    status: {
      type: String,
      enum: ["queued", "running", "succeeded", "failed", "cancelled"],
      default: "queued",
    },
    leaseOwner: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
    cancelRequestedAt: { type: Date, default: null },
    attempts: { type: Number, default: 0, min: 0 },
    runId: { type: String, default: null },
    finalUrl: { type: String, default: null },
    passages: { type: [String], default: [] },
    sources: { type: [String], default: [] },
    output: { type: Schema.Types.Mixed, default: null },
    errorCode: { type: String, default: null },
    errorMessage: { type: String, default: null },
    startedAt: { type: Date, default: undefined },
    finishedAt: { type: Date, default: undefined },
  },
  { timestamps: true },
);

// Idempotency: satu user + satu workflow + satu periode + satu requestId
// hanya boleh punya satu job. `refresh` (lihat service) memakai requestId
// baru sehingga tidak bentrok.
skyvernJobSchema.index(
  { userId: 1, workflowId: 1, period: 1, requestId: 1 },
  { unique: true },
);
skyvernJobSchema.index({ status: 1, leaseUntil: 1 });

export const SkyvernJobModel: Model<ISkyvernJob> =
  (mongoose.models.SkyvernJob as Model<ISkyvernJob>) ??
  mongoose.model<ISkyvernJob>("SkyvernJob", skyvernJobSchema);
