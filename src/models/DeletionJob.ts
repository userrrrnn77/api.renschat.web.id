import mongoose, { Schema, Types, type Model } from "mongoose";

export type DeletionJobStatus = "queued" | "running" | "completed" | "failed";
export type DeletionJobPhase =
  | "revoking_tokens"
  | "purging"
  | "reporting"
  | "done";

export interface IDeletionEntityReport {
  name: string;
  count: number;
  action: "deleted" | "deferred" | "review";
}

export interface IDeletionJobReport {
  entities: IDeletionEntityReport[];
  backupRetentionDays: number;
  userId: string;
}

export interface IDeletionJobError {
  code: string;
  message: string;
}

export interface IDeletionJob {
  userId: Types.ObjectId;
  status: DeletionJobStatus;
  phase: DeletionJobPhase;
  idempotencyKey: string;
  attempts: number;
  report?: IDeletionJobReport | null;
  error?: IDeletionJobError | null;
  requestedAt: Date;
  startedAt?: Date | null;
  finishedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const entityReportSchema = new Schema<IDeletionEntityReport>(
  {
    name: { type: String, required: true },
    count: { type: Number, required: true, min: 0 },
    action: {
      type: String,
      enum: ["deleted", "deferred", "review"],
      required: true,
    },
  },
  { _id: false },
);

const deletionReportSchema = new Schema<IDeletionJobReport>(
  {
    entities: { type: [entityReportSchema], default: [] },
    backupRetentionDays: { type: Number, required: true, min: 0 },
    userId: { type: String, required: true },
  },
  { _id: false },
);

const errorSchema = new Schema<IDeletionJobError>(
  {
    code: { type: String, required: true },
    message: { type: String, required: true },
  },
  { _id: false },
);

const deletionJobSchema = new Schema<IDeletionJob>(
  {
    userId: { type: Types.ObjectId, ref: "User", required: true },
    status: {
      type: String,
      enum: ["queued", "running", "completed", "failed"],
      default: "queued",
    },
    phase: {
      type: String,
      enum: ["revoking_tokens", "purging", "reporting", "done"],
      default: "revoking_tokens",
    },
    idempotencyKey: { type: String, required: true },
    attempts: { type: Number, default: 0, min: 0 },
    report: { type: deletionReportSchema, default: null },
    error: { type: errorSchema, default: null },
    requestedAt: { type: Date, required: true },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// Satu job aktif per user (queued/running).
deletionJobSchema.index(
  { userId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ["queued", "running"] } },
  },
);
deletionJobSchema.index({ userId: 1, requestedAt: -1 });
deletionJobSchema.index(
  { userId: 1, idempotencyKey: 1 },
  { unique: true, sparse: true },
);
deletionJobSchema.index({ status: 1, requestedAt: 1 });

export const DeletionJobModel: Model<IDeletionJob> =
  (mongoose.models.DeletionJob as Model<IDeletionJob>) ??
  mongoose.model<IDeletionJob>("DeletionJob", deletionJobSchema);
