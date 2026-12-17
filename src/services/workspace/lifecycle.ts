// backend/src/services/workspace/lifecycle.ts
//
// Kontrak siklus hidup workspace (Phase 1). Pemanggil WAJIB:
//   1. meng- derive user dari autentikasi (jangan dari body/query),
//   2. memvalidasi kepemilikan sesi lewat ensureSessionOwned(),
//   3. hanya memanggil create setelah operasi workspace pertama pasca-Send.
//
// Drop/paste, chat biasa, dan buka panel hanya boleh memanggil
// getWorkspaceStatus() / touchWorkspaceActivity() — bukan create.
import { constants as fsConstants, promises as fs } from "node:fs";
import type { Stats } from "node:fs";
import path from "node:path";
import { Types } from "mongoose";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { SessionModel } from "../../models/Session.js";
import {
  WorkspaceModel,
  type IWorkspace,
  type WorkspaceCloseReason,
  type WorkspaceStatus,
} from "../../models/Workspace.js";
import { WorkspaceJobLockModel } from "../../models/WorkspaceJob.js";
import { releaseWorkspaceLock, waitWorkspaceLock } from "./dbLock.js";

// ---------------------------------------------------------------------------
// Error kontrak (bebas dipetakan ke AppError oleh controller)
// ---------------------------------------------------------------------------
export class WorkspaceDisabledError extends Error {
  readonly code = "WORKSPACE_DISABLED";
  constructor() {
    super("WORKSPACE_ENABLED=false");
  }
}
export class WorkspaceSessionNotFoundError extends Error {
  readonly code = "WORKSPACE_SESSION_NOT_FOUND";
  constructor() {
    super("session not found");
  }
}
export class WorkspaceForbiddenError extends Error {
  readonly code = "WORKSPACE_FORBIDDEN";
  constructor() {
    super("session does not belong to user");
  }
}
export class WorkspaceQuotaError extends Error {
  readonly code = "WORKSPACE_QUOTA";
  constructor(msg: string) {
    super(msg);
  }
}
export class WorkspaceCleanupError extends Error {
  readonly code = "WORKSPACE_CLEANUP_FAILED";
  constructor(msg: string, readonly cause?: unknown) {
    super(msg);
  }
}
export class WorkspaceStopWorkError extends Error {
  readonly code = "WORKSPACE_STOP_WORK_FAILED";
  constructor(msg: string, readonly cause?: unknown) {
    super(msg);
  }
}
export class WorkspaceBootstrapError extends Error {
  readonly code = "WORKSPACE_BOOTSTRAP_FAILED";
  constructor(msg = "workspace directory unavailable", readonly cause?: unknown) {
    super(msg);
  }
}

// ---------------------------------------------------------------------------
// Konstanta & env
// ---------------------------------------------------------------------------
export const IDLE_TTL_MS = 20 * 60 * 1000; // 20 menit
export const HARD_TTL_MS = 2 * 60 * 60 * 1000; // 2 jam
export const REAPER_INTERVAL_MS = 5 * 60 * 1000; // 5 menit
export const HEARTBEAT_STALE_MS = 60 * 1000; // worker dianggap mati

function numEnv(name: string, fallback: number): number {
  const v = (env as unknown as Record<string, unknown>)[name];
  return typeof v === "number" && v > 0 ? v : fallback;
}
const idleTtlMs = () => numEnv("WORKSPACE_IDLE_TTL_MS", IDLE_TTL_MS);
const hardTtlMs = () => numEnv("WORKSPACE_HARD_TTL_MS", HARD_TTL_MS);
const reaperIntervalMs = () =>
  numEnv("WORKSPACE_REAPER_INTERVAL_MS", REAPER_INTERVAL_MS);
const heartbeatStaleMs = () =>
  numEnv("WORKSPACE_HEARTBEAT_STALE_MS", HEARTBEAT_STALE_MS);

function isEnabled(): boolean {
  return Boolean((env as unknown as Record<string, unknown>).WORKSPACE_ENABLED);
}
function assertEnabled(): void {
  if (!isEnabled()) throw new WorkspaceDisabledError();
}
function workspaceRoot(): string {
  const v = (env as unknown as Record<string, unknown>).WORKSPACE_ROOT;
  return typeof v === "string" && v.length > 0 ? v : "/var/renschat/workspaces";
}

// ---------------------------------------------------------------------------
// Hook "hentikan pekerjaan terkait" — diisi oleh layer jobs/runner.
// Lifecycle tidak tahu detail runner; kontraknya: hook harus idempoten
// dan selesai sebelum finalizeClose menghapus workdir.
// ---------------------------------------------------------------------------
export type StopWorkFn = (sessionId: Types.ObjectId) => Promise<void>;
let stopWorkHook: StopWorkFn | null = null;
export function registerStopWorkHook(fn: StopWorkFn): void {
  stopWorkHook = fn;
}

// ---------------------------------------------------------------------------
// Utilitas path & FS
// ---------------------------------------------------------------------------
export function buildWorkdir(
  userId: Types.ObjectId,
  sessionId: Types.ObjectId,
): string {
  return path.posix.join("u", userId.toString(), "s", sessionId.toString());
}

function resolveWorkdir(workdir: string): string {
  const root = path.resolve(workspaceRoot());
  const target = path.resolve(root, workdir);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`workdir escapes WORKSPACE_ROOT: ${workdir}`);
  }
  return target;
}

async function cleanupWorkdir(workdir: string): Promise<void> {
  // Idempoten: force+recursive tidak error bila sudah tidak ada.
  await fs.rm(resolveWorkdir(workdir), { recursive: true, force: true });
}

async function lstatIfExists(p: string): Promise<Stats | null> {
  try {
    return await fs.lstat(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function assertDirectoryNoSymlink(st: Stats, label: string): void {
  if (st.isSymbolicLink()) throw new Error(`${label} is a symlink`);
  if (!st.isDirectory()) throw new Error(`${label} is not a directory`);
}

async function ensureRootDirectory(root: string): Promise<void> {
  let st = await lstatIfExists(root);
  if (!st) {
    await fs.mkdir(root, { recursive: true, mode: 0o755 });
    st = await fs.lstat(root);
  }
  assertDirectoryNoSymlink(st, "workspace root");
}

async function ensureDirectoryComponent(p: string): Promise<void> {
  let st = await lstatIfExists(p);
  if (!st) {
    try {
      await fs.mkdir(p, { mode: 0o755 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    st = await fs.lstat(p);
  }
  assertDirectoryNoSymlink(st, "workspace path component");
}

export async function ensureWorkdirReady(workdir: string): Promise<void> {
  const root = path.resolve(workspaceRoot());
  await ensureRootDirectory(root);

  const normalized = path.posix.normalize(workdir);
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    path.posix.isAbsolute(normalized)
  ) {
    throw new Error("invalid workspace workdir");
  }

  let cur = root;
  for (const part of normalized.split("/")) {
    if (!part || part === "." || part === "..") {
      throw new Error("invalid workspace path component");
    }
    cur = path.join(cur, part);
    await ensureDirectoryComponent(cur);
  }

  const resolved = resolveWorkdir(workdir);
  if (resolved !== cur) {
    throw new Error("workspace workdir mismatch");
  }
  // Folder ada belum tentu bisa dipakai. Cek izin tanpa chmod host tree.
  await fs.access(
    cur,
    fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK,
  );
}

// ---------------------------------------------------------------------------
// Kepemilikan
// ---------------------------------------------------------------------------
export async function ensureSessionOwned(
  userId: Types.ObjectId,
  sessionId: Types.ObjectId,
): Promise<void> {
  const s = await SessionModel.findById(sessionId).select({ userId: 1 }).lean();
  if (!s) throw new WorkspaceSessionNotFoundError();
  if (String((s as { userId: Types.ObjectId }).userId) !== String(userId)) {
    throw new WorkspaceForbiddenError();
  }
}

// ---------------------------------------------------------------------------
// Create (lazy + idempoten + aman untuk create bersamaan)
// ---------------------------------------------------------------------------
export async function createOrGetActiveWorkspace(params: {
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  projectId?: Types.ObjectId | null;
  ownedBy: string;
}): Promise<IWorkspace> {
  assertEnabled();
  await ensureSessionOwned(params.userId, params.sessionId);

  const now = new Date();
  const workdir = buildWorkdir(params.userId, params.sessionId);
  const insert = {
    userId: params.userId,
    sessionId: params.sessionId,
    projectId: params.projectId ?? null,
    status: "active" as const,
    workdir,
    ownedBy: params.ownedBy,
    heartbeatAt: now,
    idleExpiresAt: new Date(now.getTime() + idleTtlMs()),
    hardExpiresAt: new Date(now.getTime() + hardTtlMs()),
    lastActivityAt: now,
  };

  let doc: IWorkspace | null = null;
  try {
    // Upsert atomik: dua create simultan → satu insert, yang lain
    // mendapat dokumen yang sama (unique partial index menangkap race).
    doc = (await WorkspaceModel.findOneAndUpdate(
      { sessionId: params.sessionId, status: "active" },
      { $setOnInsert: insert },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
    ).lean()) as IWorkspace | null;
  } catch (err: unknown) {
    const code = (err as { code?: number }).code;
    if (code !== 11000) throw err;

    const existing = (await WorkspaceModel.findOne({
      sessionId: params.sessionId,
      status: "active",
    }).lean()) as IWorkspace | null;
    if (!existing) {
      // Ada dokumen closing/closed/expired yang menahan unique index.
      // Jangan hidupkan ulang status lama.
      throw new WorkspaceBootstrapError("workspace is not active", err);
    }
    doc = existing;
  }

  if (!doc) {
    throw new WorkspaceBootstrapError("workspace metadata unavailable");
  }

  // Metadata masih "active" tapi TTL lewat (belum di-reap): jangan buat
  // ulang foldernya.
  const checkedAt = Date.now();
  if (
    doc.hardExpiresAt.getTime() <= checkedAt ||
    doc.idleExpiresAt.getTime() <= checkedAt
  ) {
    throw new WorkspaceBootstrapError("workspace expired");
  }

  try {
    await ensureWorkdirReady(doc.workdir);
  } catch (err) {
    logger.error(
      {
        err,
        sessionId: params.sessionId,
        workspaceId: doc._id,
        stage: "bootstrap",
      },
      "workspace directory bootstrap gagal",
    );
    throw new WorkspaceBootstrapError("workspace directory unavailable", err);
  }

  return doc;
}

// ---------------------------------------------------------------------------
// Aktivitas (dipanggil setelah Send) — hanya memperpanjang idle TTL.
// ---------------------------------------------------------------------------
export async function touchWorkspaceActivity(
  sessionId: Types.ObjectId,
  now: Date = new Date(),
): Promise<void> {
  assertEnabled();
  await WorkspaceModel.updateOne(
    { sessionId, status: "active" },
    {
      $set: {
        lastActivityAt: now,
        idleExpiresAt: new Date(now.getTime() + idleTtlMs()),
        heartbeatAt: now,
      },
    },
  );
}

export async function heartbeatWorkspace(
  workspaceId: Types.ObjectId,
  now: Date = new Date(),
): Promise<void> {
  await WorkspaceModel.updateOne(
    { _id: workspaceId, status: { $in: ["active", "closing"] } },
    { $set: { heartbeatAt: now } },
  );
}

// ---------------------------------------------------------------------------
// Closing & close (idempoten)
// ---------------------------------------------------------------------------
export async function markClosing(params: {
  sessionId: Types.ObjectId;
  reason: WorkspaceCloseReason;
  expectedUserId?: Types.ObjectId;
  now?: Date;
}): Promise<boolean> {
  assertEnabled();
  const now = params.now ?? new Date();
  const filter: Record<string, unknown> = {
    sessionId: params.sessionId,
    status: "active",
  };
  if (params.expectedUserId) filter.userId = params.expectedUserId;
  const res = await WorkspaceModel.updateOne(filter, {
    $set: {
      status: "closing",
      closingAt: now,
      closeReason: params.reason,
    },
  });
  return res.modifiedCount > 0;
}

/**
 * Close penuh: tandai closing → hentikan pekerjaan → cleanup FS →
 * finalisasi. Aman dipanggil dua kali (panggilan kedua no-op).
 */
export async function closeWorkspace(params: {
  sessionId: Types.ObjectId;
  reason: WorkspaceCloseReason;
  expectedUserId?: Types.ObjectId;
}): Promise<void> {
  assertEnabled();
  const first = await markClosing(params);
  // Bila sudah closing/closed, tetap lanjut ke finalize (mungkin
  // cleanup sebelumnya gagal) — finalize idempoten.
  if (!first) {
    const still = await WorkspaceModel.exists({
      sessionId: params.sessionId,
      status: "closing",
    });
    if (!still) return; // sudah closed/expired/failed → selesai
  }

  if (stopWorkHook) {
    try {
      await stopWorkHook(params.sessionId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(
        { err, sessionId: params.sessionId, stage: "stop_work" },
        "stopWorkHook gagal",
      );
      throw new WorkspaceStopWorkError(msg, err);
    }
  }
  await finalizeClose(params.sessionId);
}

async function finalizeClose(sessionId: Types.ObjectId): Promise<void> {
  const doc = await WorkspaceModel.findOne({
    sessionId,
    status: "closing",
  }).lean();
  if (!doc) return;
  const holder = new Types.ObjectId();
  const owner = `close-${process.pid}`;
  try {
    // Jangan hapus folder selagi ada job atau mutasi yang memegang lock.
    if (!(await waitWorkspaceLock(doc._id, holder, owner, 30_000, 5_000))) {
      throw new Error("workspace still busy");
    }
    await cleanupWorkdir(doc.workdir);
    await WorkspaceModel.updateOne(
      { _id: doc._id, status: "closing" },
      {
        $set: {
          status: "closed",
          closedAt: new Date(),
          cleanupAt: new Date(),
          cleanupError: null,
        },
      },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await WorkspaceModel.updateOne(
      { _id: doc._id, status: "closing" },
      { $set: { cleanupError: msg } },
    );
    logger.error(
      { err, sessionId, stage: "finalize_close" },
      "workspace cleanup gagal",
    );
    throw new WorkspaceCleanupError(msg, err);
  } finally {
    await releaseWorkspaceLock(doc._id, holder, owner).catch((err) => {
      logger.warn({ err, sessionId }, "close lock release failed");
    });
  }
}

// ---------------------------------------------------------------------------
// Hook sesi & logout
// ---------------------------------------------------------------------------
export async function onSessionDeleted(session: {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
}): Promise<void> {
  await closeWorkspace({
    sessionId: session._id,
    reason: "session_deleted",
    expectedUserId: session.userId,
  });
}

/**
 * Logout eksplisit.
 *
 * SCOPE (didokumentasikan):
 *  - Bila implementasi logout berlaku PER AUTH-SESSION: panggil
 *    closeWorkspace() untuk tiap chat-session yang terkait dengan
 *    auth-session tersebut (caller yang memetakan), atau
 *    closeAllForUser(userId, "logout") bila logout menutup seluruh akun.
 *  - Bila logout berlaku SELURUH AKUN: panggil closeAllForUser(userId).
 */
export async function closeAllForUser(
  userId: Types.ObjectId,
  reason: WorkspaceCloseReason = "logout",
): Promise<number> {
  assertEnabled();
  const docs = await WorkspaceModel.find({
    userId,
    status: { $in: ["active", "closing"] },
  })
    .select({ _id: 1, sessionId: 1 })
    .lean();
  let n = 0;
  for (const d of docs) {
    try {
      await closeWorkspace({
        sessionId: d.sessionId,
        reason,
        expectedUserId: userId,
      });
      n += 1;
    } catch (err) {
      logger.error(
        { err, sessionId: d.sessionId },
        "closeAllForUser: close gagal",
      );
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// Kuota — DIPISAH: jumlah workspace idle vs kuota run vs scratch.
// ---------------------------------------------------------------------------
export async function countActiveWorkspaces(
  userId: Types.ObjectId,
): Promise<number> {
  return WorkspaceModel.countDocuments({
    userId,
    status: { $in: ["active", "closing"] },
  });
}

export async function getRunQuotaSnapshot(sessionId: Types.ObjectId): Promise<{
  maxConcurrent: number;
  maxTotal: number;
  usedTotal: number;
}> {
  const doc = await WorkspaceModel.findOne({ sessionId })
    .select({ runQuota: 1 })
    .lean();
  const q = (doc?.runQuota ?? {}) as {
    maxConcurrent?: number;
    maxTotal?: number;
    usedTotal?: number;
  };
  return {
    maxConcurrent: q.maxConcurrent ?? 1,
    maxTotal: q.maxTotal ?? 0,
    usedTotal: q.usedTotal ?? 0,
  };
}

export async function getScratchUsage(userId: Types.ObjectId): Promise<{
  userBytes: number;
  globalBytes: number;
}> {
  const [userAgg, globalAgg] = await Promise.all([
    WorkspaceModel.aggregate<{ total: number }>([
      { $match: { userId, status: { $in: ["active", "closing"] } } },
      { $group: { _id: null, total: { $sum: "$scratch.bytes" } } },
    ]),
    WorkspaceModel.aggregate<{ total: number }>([
      { $match: { status: { $in: ["active", "closing"] } } },
      { $group: { _id: null, total: { $sum: "$scratch.bytes" } } },
    ]),
  ]);
  return {
    userBytes: userAgg[0]?.total ?? 0,
    globalBytes: globalAgg[0]?.total ?? 0,
  };
}

export async function checkScratchQuota(
  userId: Types.ObjectId,
  addBytes: number,
): Promise<void> {
  const userMax = numEnv("WORKSPACE_SCRATCH_USER_BYTES", 64 * 1024 * 1024);
  const globalMax = numEnv(
    "WORKSPACE_SCRATCH_GLOBAL_BYTES",
    2 * 1024 * 1024 * 1024,
  );
  const { userBytes, globalBytes } = await getScratchUsage(userId);
  if (userBytes + addBytes > userMax) {
    throw new WorkspaceQuotaError("scratch quota (user) terlampaui");
  }
  if (globalBytes + addBytes > globalMax) {
    throw new WorkspaceQuotaError("scratch quota (global) terlampaui");
  }
}

// ---------------------------------------------------------------------------
// Status untuk client
// ---------------------------------------------------------------------------
export type WorkspaceStatusPayload = {
  enabled: boolean;
  status: WorkspaceStatus | "none";
  reason: WorkspaceCloseReason | null;
  idleExpiresAt: string | null;
  hardExpiresAt: string | null;
  closingAt: string | null;
  closedAt: string | null;
};

function effectiveStatus(
  doc: Pick<
    IWorkspace,
    "status" | "idleExpiresAt" | "hardExpiresAt" | "closeReason"
  >,
  now: number,
): { status: WorkspaceStatus; reason: WorkspaceCloseReason | null } {
  if (doc.status !== "active") {
    return { status: doc.status, reason: doc.closeReason ?? null };
  }
  if (doc.hardExpiresAt.getTime() <= now) {
    return { status: "expired", reason: "hard_ttl" };
  }
  if (doc.idleExpiresAt.getTime() <= now) {
    return { status: "expired", reason: "idle_ttl" };
  }
  return { status: "active", reason: null };
}

export async function getWorkspaceStatus(
  userId: Types.ObjectId,
  sessionId: Types.ObjectId,
): Promise<WorkspaceStatusPayload> {
  if (!isEnabled()) {
    return {
      enabled: false,
      status: "none",
      reason: null,
      idleExpiresAt: null,
      hardExpiresAt: null,
      closingAt: null,
      closedAt: null,
    };
  }
  await ensureSessionOwned(userId, sessionId);
  const doc = await WorkspaceModel.findOne({ sessionId })
    .sort({ createdAt: -1 })
    .lean();
  if (!doc) {
    return {
      enabled: true,
      status: "none",
      reason: null,
      idleExpiresAt: null,
      hardExpiresAt: null,
      closingAt: null,
      closedAt: null,
    };
  }
  const eff = effectiveStatus(doc, Date.now());
  return {
    enabled: true,
    status: eff.status,
    reason: eff.reason,
    idleExpiresAt: doc.idleExpiresAt.toISOString(),
    hardExpiresAt: doc.hardExpiresAt.toISOString(),
    closingAt: doc.closingAt ? doc.closingAt.toISOString() : null,
    closedAt: doc.closedAt ? doc.closedAt.toISOString() : null,
  };
}

// ---------------------------------------------------------------------------
// Reaper (interval 5 menit, idempoten, termasuk proses sebelumnya mati)
//
// Interpretasi "miliknya": workspace dengan heartbeat basi dianggap
// yatim — pemiliknya (proses sebelumnya / worker lain yang mati) tidak
// mungkin lagi memperpanjang. Semua worker boleh membersihkannya agar
// resource tidak menggantung. Workspace milik worker yang masih hidup
// (heartbeat segar) tidak disentuh.
// ---------------------------------------------------------------------------
export type ReapResult = { scanned: number; closed: number; failed: number };

export async function reapOnce(now: Date = new Date()): Promise<ReapResult> {
  if (!isEnabled()) return { scanned: 0, closed: 0, failed: 0 };
  // Phase 2 — heartbeat-stale SENDIRIAN bukan trigger reaper sebelum
  // idle/hard TTL. Hanya idle/hard TTL yang menjadi trigger. Hal ini
  // mencegah reaper menghapus workspace yang masih aktif hanya karena
  // heartbeat sesaat lewat, mis. GC pause atau worker restart.
  // `heartbeatStaleMs` dipertahankan sebagai hint untuk log saja bila
  // suatu saat dipakai metrik, tidak sebagai trigger.
  const docs = await WorkspaceModel.find({
    status: "active",
    $or: [
      { idleExpiresAt: { $lt: now } },
      { hardExpiresAt: { $lt: now } },
    ],
  })
    .limit(200)
    .lean();

  let closed = 0;
  let failed = 0;
  for (const doc of docs) {
    const hardExpired = doc.hardExpiresAt < now;
    if (!hardExpired) {
      // idle TTL: skip bila ada lock job dengan lease segar. Job yang
      // masih hidup memegang lock; heartbeat job juga memperpanjang
      // idle TTL, jadi celahnya hanya jendela singkat sebelum
      // heartbeat berikutnya. Defense-in-depth untuk jendela itu.
      try {
        const lock = await WorkspaceJobLockModel.findOne({
          workspaceId: doc._id,
          leaseUntil: { $gt: now },
        })
          .select({ _id: 1 })
          .lean();
        if (lock) continue;
      } catch (err) {
        logger.warn(
          { err, sessionId: doc.sessionId },
          "workspace reaper: job lock check failed; skipping",
        );
        continue;
      }
    }
    const reason: WorkspaceCloseReason = hardExpired ? "hard_ttl" : "idle_ttl";
    try {
      await closeWorkspace({
        sessionId: doc.sessionId,
        reason,
        expectedUserId: doc.userId,
      });
      closed += 1;
    } catch (err) {
      failed += 1;
      logger.error(
        { err, sessionId: doc.sessionId },
        "workspace reaper: close gagal (metadata dipertahankan)",
      );
    }
  }
  // Closing yang macet dicoba ulang, maksimal 20 per tick.
  const stuck = await WorkspaceModel.find({
    status: "closing",
    updatedAt: { $lt: new Date(now.getTime() - 60_000) },
  })
    .sort({ updatedAt: 1 })
    .limit(20)
    .lean();
  for (const doc of stuck) {
    try {
      await closeWorkspace({
        sessionId: doc.sessionId,
        reason: doc.closeReason ?? "error",
        expectedUserId: doc.userId,
      });
      closed += 1;
    } catch (err) {
      failed += 1;
      logger.error(
        { err, sessionId: doc.sessionId },
        "workspace reaper: retry close gagal",
      );
    }
  }

  return { scanned: docs.length + stuck.length, closed, failed };
}

export function startWorkspaceReaper(): { stop: () => Promise<void> } {
  let timer: NodeJS.Timeout | null = null;
  const tick = async (): Promise<void> => {
    try {
      await reapOnce();
    } catch (err) {
      logger.error({ err }, "workspace reaper tick gagal");
    }
  };
  timer = setInterval(() => void tick(), reaperIntervalMs());
  timer.unref?.();
  return {
    stop: async () => {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
