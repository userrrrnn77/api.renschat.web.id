// backend/src/models/Workspace.ts
//
// Phase 1 — workspace lifecycle & ownership.
//
// Kunci keunikan: satu workspace aktif/closing per SESI (sessionId),
// bukan per project. projectId hanya konteks opsional sehingga dua sesi
// dengan projectId yang sama tetap memiliki workspace terpisah.
//
// Metadata dipertahankan sampai cleanup FS berhasil (lihat lifecycle.reapOnce).
import mongoose, {
  Schema,
  Types,
  type InferSchemaType,
  type Model,
} from "mongoose";

export const WORKSPACE_STATUSES = [
  "active",
  "closing",
  "closed",
  "expired",
  "failed",
] as const;
export type WorkspaceStatus = (typeof WORKSPACE_STATUSES)[number];

export const WORKSPACE_CLOSE_REASONS = [
  "user_close",
  "user_discard",
  "session_deleted",
  "logout",
  "idle_ttl",
  "hard_ttl",
  "reaper_orphan",
  "error",
] as const;
export type WorkspaceCloseReason = (typeof WORKSPACE_CLOSE_REASONS)[number];

const runQuotaSchema = new Schema(
  {
    // Kuota run — TERPISAH dari jumlah workspace idle.
    maxConcurrent: { type: Number, default: 1, min: 0 },
    maxTotal: { type: Number, default: 0, min: 0 }, // 0 = tak terbatas
    usedTotal: { type: Number, default: 0, min: 0 },
  },
  { _id: false },
);

const scratchSchema = new Schema(
  {
    // Pencatatan pemakaian; enforcement per-user & global ada di layer
    // files/lifecycle (lihat checkScratchQuota).
    bytes: { type: Number, default: 0, min: 0 },
    files: { type: Number, default: 0, min: 0 },
  },
  { _id: false },
);

const workspaceSchema = new Schema(
  {
    userId: { type: Types.ObjectId, ref: "User", required: true },
    sessionId: { type: Types.ObjectId, ref: "Session", required: true },
    // Konteks saja — bukan bagian dari kunci keunikan.
    projectId: { type: Types.ObjectId, ref: "Project", default: null },

    status: {
      type: String,
      enum: WORKSPACE_STATUSES,
      default: "active",
      required: true,
    },

    // Path relatif terhadap WORKSPACE_ROOT. Disimpan agar reaper dapat
    // cleanup tanpa menebak.
    workdir: { type: String, required: true },

    // Identitas proses/worker pemilik + heartbeat. Reaper memperlakukan
    // heartbeat basi sebagai yatim (termasuk proses sebelumnya yang mati).
    ownedBy: { type: String, default: null },
    heartbeatAt: { type: Date, default: () => new Date() },

    // Idle TTL diperpanjang oleh aktivitas; hard TTL TIDAK pernah
    // diperpanjang (dihitung dari createdAt).
    idleExpiresAt: { type: Date, required: true },
    hardExpiresAt: { type: Date, required: true },
    lastActivityAt: { type: Date, default: () => new Date() },

    closingAt: { type: Date, default: null },
    closedAt: { type: Date, default: null },
    closeReason: {
      type: String,
      enum: WORKSPACE_CLOSE_REASONS,
      default: null,
    },

    // Cleanup FS: metadata baru boleh dihapus setelah cleanupAt terisi.
    cleanupAt: { type: Date, default: null },
    cleanupError: { type: String, default: null },

    runQuota: { type: runQuotaSchema, default: () => ({}) },
    scratch: { type: scratchSchema, default: () => ({}) },
  },
  { timestamps: true },
);

// Unik: maksimal satu workspace aktif/closing per sesi. Partial filter
// membiarkan riwayat (closed/expired/failed) menumpuk untuk audit.
workspaceSchema.index(
  { sessionId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ["active", "closing"] } },
    name: "uniq_active_workspace_per_session",
  },
);

workspaceSchema.index({ userId: 1, status: 1, updatedAt: -1 });
workspaceSchema.index({ status: 1, idleExpiresAt: 1 });
workspaceSchema.index({ status: 1, hardExpiresAt: 1 });
workspaceSchema.index({ status: 1, heartbeatAt: 1 });

// Mongoose 9's `InferSchemaType` tidak menyertakan `_id` untuk schema
// dengan custom index. Augment eksplisit agar caller (route, test) yang
// butuh `_id` mendapat tipe yang benar tanpa `as any`.
export type IWorkspace = InferSchemaType<typeof workspaceSchema> & {
  _id: Types.ObjectId;
};

export const WorkspaceModel: Model<IWorkspace> =
  (mongoose.models.Workspace as Model<IWorkspace>) ??
  mongoose.model<IWorkspace>("Workspace", workspaceSchema);
