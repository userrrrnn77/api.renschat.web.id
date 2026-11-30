import mongoose, { Schema, Types, type Model } from "mongoose";

export type ExportJobKind = "account" | "conversation";
export type ExportJobStatus =
  | "queued"
  | "running"
  | "ready"
  | "failed"
  | "expired";

export interface IExportJobError {
  code: string;
  message: string;
}

export interface IExportJob {
  userId: Types.ObjectId;
  kind: ExportJobKind;
  conversationId?: Types.ObjectId | null;
  status: ExportJobStatus;
  idempotencyKey: string;
  attempts: number;
  artifactKey?: string | null;
  artifactSize?: number | null;
  artifactMime: string;
  error?: IExportJobError | null;
  report?: Record<string, unknown> | null;
  requestedAt: Date;
  startedAt?: Date | null;
  finishedAt?: Date | null;
  lastSignedAt?: Date | null;
  downloadCount: number;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const errorSchema = new Schema<IExportJobError>(
  {
    code: { type: String, required: true },
    message: { type: String, required: true },
  },
  { _id: false },
);

const exportJobSchema = new Schema<IExportJob>(
  {
    userId: { type: Types.ObjectId, ref: "User", required: true },
    kind: {
      type: String,
      enum: ["account", "conversation"],
      required: true,
    },
    conversationId: { type: Types.ObjectId, ref: "Session", default: null },
    status: {
      type: String,
      enum: ["queued", "running", "ready", "failed", "expired"],
      default: "queued",
    },
    idempotencyKey: { type: String, required: true },
    attempts: { type: Number, default: 0, min: 0 },
    artifactKey: { type: String, default: null },
    artifactSize: { type: Number, default: null },
    artifactMime: { type: String, default: "application/zip" },
    error: { type: errorSchema, default: null },
    report: { type: Schema.Types.Mixed, default: null },
    requestedAt: { type: Date, required: true },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    lastSignedAt: { type: Date, default: null },
    downloadCount: { type: Number, default: 0, min: 0 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

exportJobSchema.index({ userId: 1, requestedAt: -1 });
exportJobSchema.index(
  { userId: 1, idempotencyKey: 1 },
  { unique: true, sparse: true },
);
exportJobSchema.index({ status: 1, requestedAt: 1 });
exportJobSchema.index({ status: 1, expiresAt: 1 });

export const ExportJobModel: Model<IExportJob> =
  (mongoose.models.ExportJob as Model<IExportJob>) ??
  mongoose.model<IExportJob>("ExportJob", exportJobSchema);
