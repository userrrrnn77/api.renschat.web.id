// src/models/TurnUsage.ts
import mongoose, { Schema, Types, type Model } from "mongoose";

export interface ITurnUsage {
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  runId: Types.ObjectId;
  at: Date;
  status: "done" | "aborted" | "error";
  cached: boolean;
  errorCode?: string;
  modelCalls: number;
  unreportedCalls: number;
  /** null = tidak ada call yang melaporkan usage (bukan nol). */
  reportedTokens: number | null;
  /** Estimasi lokal hanya untuk call tanpa usage terlapor. */
  estimatedTokens: number;
  /** null = biaya tidak diketahui (tarif/usage tidak lengkap). */
  estimatedUsd: number | null;
  unpricedCalls: number;
  models: string[];
}

const turnUsageSchema = new Schema<ITurnUsage>({
  userId: { type: Types.ObjectId, ref: "User", required: true },
  sessionId: { type: Types.ObjectId, ref: "Session", required: true },
  runId: { type: Types.ObjectId, required: true },
  at: { type: Date, required: true },
  status: { type: String, enum: ["done", "aborted", "error"], required: true },
  cached: { type: Boolean, default: false },
  errorCode: String,
  modelCalls: { type: Number, default: 0, min: 0 },
  unreportedCalls: { type: Number, default: 0, min: 0 },
  reportedTokens: { type: Number, default: null },
  estimatedTokens: { type: Number, default: 0, min: 0 },
  estimatedUsd: { type: Number, default: null },
  unpricedCalls: { type: Number, default: 0, min: 0 },
  models: { type: [String], default: [] },
});

turnUsageSchema.index({ runId: 1 }, { unique: true });
turnUsageSchema.index({ userId: 1, at: -1 });
turnUsageSchema.index({ at: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

export const TurnUsageModel: Model<ITurnUsage> =
  (mongoose.models.TurnUsage as Model<ITurnUsage>) ??
  mongoose.model<ITurnUsage>("TurnUsage", turnUsageSchema);
