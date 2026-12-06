// src/models/BrowserUseJob.ts
import mongoose, { Schema, Types, type Model } from "mongoose";

export type BrowserUseJobStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface IBrowserUseJob {
  userId: Types.ObjectId;
  sessionId?: Types.ObjectId;
  task: string;
  indexUrl: string;
  allowedDomains: string[];
  status: BrowserUseJobStatus;
  leaseOwner?: string | null;
  leaseUntil?: Date | null;
  cancelRequestedAt?: Date | null;
  attempts: number;
  finalUrl?: string | null;
  passages: string[];
  usageTotalTokens?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  startedAt?: Date;
  finishedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const browserUseJobSchema = new Schema<IBrowserUseJob>(
  {
    userId: { type: Types.ObjectId, ref: "User", required: true },
    sessionId: { type: Types.ObjectId, ref: "Session", default: undefined },
    task: { type: String, required: true },
    indexUrl: { type: String, required: true },
    allowedDomains: { type: [String], required: true },
    status: {
      type: String,
      enum: ["queued", "running", "succeeded", "failed", "cancelled"],
      default: "queued",
    },
    leaseOwner: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
    cancelRequestedAt: { type: Date, default: null },
    attempts: { type: Number, default: 0, min: 0 },
    finalUrl: { type: String, default: null },
    passages: { type: [String], default: [] },
    usageTotalTokens: { type: Number, default: null },
    errorCode: { type: String, default: null },
    errorMessage: { type: String, default: null },
    startedAt: { type: Date, default: undefined },
    finishedAt: { type: Date, default: undefined },
  },
  { timestamps: true },
);

browserUseJobSchema.index({ userId: 1, status: 1 });
browserUseJobSchema.index({ status: 1, leaseUntil: 1 });

export const BrowserUseJobModel: Model<IBrowserUseJob> =
  (mongoose.models.BrowserUseJob as Model<IBrowserUseJob>) ??
  mongoose.model<IBrowserUseJob>("BrowserUseJob", browserUseJobSchema);
