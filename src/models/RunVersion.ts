// backend/src/models/RunVersion.ts
import mongoose, { Schema, type Model } from "mongoose";
import type { VersionStamp } from "../services/eval/versionIdentity.js";

export interface IRunVersion extends VersionStamp {}

const runVersionSchema = new Schema<IRunVersion>({
  identityVersion: { type: String, required: true },
  runId: { type: String, required: true },
  variant: { type: String, enum: ["baseline", "candidate"], required: true },
  promptVersion: { type: String, required: true },
  promptHash: { type: String, required: true },
  contextBuilderVersion: { type: String, required: true },
  retrievalVersion: { type: String, required: true },
  routingVersion: { type: String, required: true },
  model: { type: String, required: true },
  reasoning: { type: String, required: true },
  maxTokens: { type: Number, required: true, min: 0 },
  harnessEnabled: { type: Boolean, required: true },
  datasetVersion: { type: String, required: true },
  configHash: { type: String, required: true },
  compatibility: {
    type: String,
    enum: ["current", "legacy_missing"],
    required: true,
  },
  createdAt: { type: Date, required: true },
});

runVersionSchema.index({ runId: 1 }, { unique: true });
runVersionSchema.index({ configHash: 1, createdAt: -1 });
runVersionSchema.index({ variant: 1, createdAt: -1 });

export const RunVersionModel: Model<IRunVersion> =
  (mongoose.models.RunVersion as Model<IRunVersion>) ??
  mongoose.model<IRunVersion>("RunVersion", runVersionSchema);
