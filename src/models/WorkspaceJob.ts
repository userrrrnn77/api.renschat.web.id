// src/models/WorkspaceJob.ts
import mongoose, { Schema, Types, type Model } from "mongoose";

export type WorkspaceJobProfile = "test" | "typecheck";
export type WorkspaceJobStatus =
  | "queued"
  | "running"
  | "cancelling"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "expired";

export interface IWorkspaceJobLog {
  seq: number;
  stream: "stdout" | "stderr";
  text: string;
  at: Date;
}

export interface IWorkspaceJobError {
  code: string;
  message: string;
}

export interface IWorkspaceJob {
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  workspaceId: Types.ObjectId;
  turnId?: string | null;
  runId?: string | null;
  idempotencyKey: string;
  /** Phase 3 — versi input (hash path+revision) yang dihitung server. */
  inputVersion?: string | null;
  profile: WorkspaceJobProfile;
  status: WorkspaceJobStatus;
  attempts: number;
  fence: number;
  leaseOwner?: string | null;
  leaseUntil?: Date | null;
  heartbeatAt?: Date | null;
  cancelRequestedAt?: Date | null;
  cancelledAt?: Date | null;
  queuedAt: Date;
  startedAt?: Date | null;
  finishedAt?: Date | null;
  hardExpiresAt: Date;
  exitCode?: number | null;
  ok?: boolean | null;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  error?: IWorkspaceJobError | null;
  stdout: string;
  stderr: string;
  logs: IWorkspaceJobLog[];
  logTruncated: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const logSchema = new Schema<IWorkspaceJobLog>(
  {
    seq: { type: Number, required: true },
    stream: { type: String, enum: ["stdout", "stderr"], required: true },
    text: { type: String, required: true },
    at: { type: Date, required: true },
  },
  { _id: false },
);

const errorSchema = new Schema<IWorkspaceJobError>(
  {
    code: { type: String, required: true },
    message: { type: String, required: true },
  },
  { _id: false },
);

const workspaceJobSchema = new Schema<IWorkspaceJob>(
  {
    userId: { type: Types.ObjectId, ref: "User", required: true },
    sessionId: { type: Types.ObjectId, ref: "Session", required: true },
    workspaceId: { type: Types.ObjectId, ref: "Workspace", required: true },
    turnId: { type: String, default: null },
    runId: { type: String, default: null },
    idempotencyKey: { type: String, required: true },
    inputVersion: { type: String, default: null },
    profile: { type: String, enum: ["test", "typecheck"], required: true },
    status: {
      type: String,
      enum: [
        "queued",
        "running",
        "cancelling",
        "succeeded",
        "failed",
        "cancelled",
        "expired",
      ],
      default: "queued",
      required: true,
    },
    attempts: { type: Number, default: 0, min: 0 },
    fence: { type: Number, default: 0, min: 0 },
    leaseOwner: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
    heartbeatAt: { type: Date, default: null },
    cancelRequestedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    queuedAt: { type: Date, required: true },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    hardExpiresAt: { type: Date, required: true },
    exitCode: { type: Number, default: null },
    ok: { type: Boolean, default: null },
    timedOut: { type: Boolean, default: false },
    aborted: { type: Boolean, default: false },
    truncated: { type: Boolean, default: false },
    error: { type: errorSchema, default: null },
    stdout: { type: String, default: "" },
    stderr: { type: String, default: "" },
    logs: { type: [logSchema], default: [] },
    logTruncated: { type: Boolean, default: false },
  },
  { timestamps: true },
);

workspaceJobSchema.index({ userId: 1, idempotencyKey: 1 }, { unique: true });
workspaceJobSchema.index({ status: 1, queuedAt: 1 });
workspaceJobSchema.index({ status: 1, leaseUntil: 1 });
workspaceJobSchema.index({ workspaceId: 1, status: 1 });
workspaceJobSchema.index({ sessionId: 1, turnId: 1 });
workspaceJobSchema.index({ sessionId: 1, runId: 1 });
workspaceJobSchema.index({ hardExpiresAt: 1 });

export const WorkspaceJobModel: Model<IWorkspaceJob> =
  (mongoose.models.WorkspaceJob as Model<IWorkspaceJob>) ??
  mongoose.model<IWorkspaceJob>("WorkspaceJob", workspaceJobSchema);

export interface IWorkspaceJobLock {
  workspaceId: Types.ObjectId;
  jobId?: Types.ObjectId | null;
  leaseOwner?: string | null;
  leaseUntil?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const workspaceJobLockSchema = new Schema<IWorkspaceJobLock>(
  {
    workspaceId: { type: Types.ObjectId, ref: "Workspace", required: true },
    jobId: { type: Types.ObjectId, ref: "WorkspaceJob", default: null },
    leaseOwner: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
  },
  { timestamps: true },
);

workspaceJobLockSchema.index({ workspaceId: 1 }, { unique: true });
workspaceJobLockSchema.index({ leaseUntil: 1 });

export const WorkspaceJobLockModel: Model<IWorkspaceJobLock> =
  (mongoose.models.WorkspaceJobLock as Model<IWorkspaceJobLock>) ??
  mongoose.model<IWorkspaceJobLock>("WorkspaceJobLock", workspaceJobLockSchema);
