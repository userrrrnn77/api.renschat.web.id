// src/services/workspace/jobs.ts
import { randomUUID } from "node:crypto";
import {
  Types,
  type HydratedDocument,
  type UpdateWithAggregationPipeline,
} from "mongoose";
import { acquireWorkspaceLock, releaseWorkspaceLock } from "./dbLock.js";
import { dockerCli } from "./dockerCli.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { AppError } from "../../middleware/error.js";
import { WorkspaceModel } from "../../models/Workspace.js";
import {
  WorkspaceJobModel,
  WorkspaceJobLockModel,
  type IWorkspaceJob,
  type WorkspaceJobProfile,
  type WorkspaceJobStatus,
} from "../../models/WorkspaceJob.js";
import {
  ensureSessionOwned,
  heartbeatWorkspace,
  touchWorkspaceActivity,
} from "./lifecycle.js";
import { TurnReceiptModel } from "../../models/TurnReceipt.js";
import { runWorkspace, type WorkspaceRunResult } from "./runner.js";

const TERMINAL: WorkspaceJobStatus[] = [
  "succeeded",
  "failed",
  "cancelled",
  "expired",
];

function numEnv(name: string, fallback: number): number {
  const v = (env as unknown as Record<string, unknown>)[name];
  return typeof v === "number" && v > 0 ? v : fallback;
}

const leaseMs = () => numEnv("WORKSPACE_JOB_LEASE_MS", 30_000);
const heartbeatMs = () => numEnv("WORKSPACE_JOB_HEARTBEAT_MS", 3_000);
const pollMs = () => numEnv("WORKSPACE_JOB_POLL_MS", 750);
const logMaxBytes = () => numEnv("WORKSPACE_JOB_LOG_BYTES", 64 * 1024);
const logMaxEntries = () => numEnv("WORKSPACE_JOB_LOG_ENTRIES", 200);

export type WorkspaceJobPayload = {
  id: string;
  status: WorkspaceJobStatus;
  profile: WorkspaceJobProfile;
  sessionId: string;
  workspaceId: string;
  turnId: string | null;
  runId: string | null;
  idempotencyKey: string;
  attempts: number;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  cancelRequestedAt: string | null;
  cancelledAt: string | null;
  exitCode: number | null;
  ok: boolean | null;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  error: { code: string; message: string } | null;
};

function isTerminal(status: WorkspaceJobStatus): boolean {
  return TERMINAL.includes(status);
}

function toPayload(
  job: IWorkspaceJob & { _id: Types.ObjectId },
): WorkspaceJobPayload {
  return {
    id: String(job._id),
    status: job.status,
    profile: job.profile,
    sessionId: String(job.sessionId),
    workspaceId: String(job.workspaceId),
    turnId: job.turnId ?? null,
    runId: job.runId ?? null,
    idempotencyKey: job.idempotencyKey,
    attempts: job.attempts,
    queuedAt: job.queuedAt.toISOString(),
    startedAt: job.startedAt ? job.startedAt.toISOString() : null,
    finishedAt: job.finishedAt ? job.finishedAt.toISOString() : null,
    cancelRequestedAt: job.cancelRequestedAt
      ? job.cancelRequestedAt.toISOString()
      : null,
    cancelledAt: job.cancelledAt ? job.cancelledAt.toISOString() : null,
    exitCode: job.exitCode ?? null,
    ok: job.ok ?? null,
    timedOut: job.timedOut,
    aborted: job.aborted,
    truncated: job.truncated,
    error: job.error ?? null,
  };
}

export async function enqueueWorkspaceJob(input: {
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  workspaceId?: Types.ObjectId;
  profile: WorkspaceJobProfile;
  turnId?: string;
  runId?: string;
  idempotencyKey?: string;
  inputVersion?: string;
  /** Phase 3 — bila ada job aktif pada turn ini, kembalikan job itu. */
  reuseActiveForTurn?: boolean;
}): Promise<WorkspaceJobPayload> {
  await ensureSessionOwned(input.userId, input.sessionId);

  // Job hanya dieksekusi oleh worker.ts.
  if (!env.WORKER_ENABLED || !env.WORKSPACE_RUN_ENABLED) {
    throw new AppError(
      "WORKSPACE_WORKER_UNAVAILABLE",
      503,
      "Worker workspace tidak dikonfigurasi (WORKER_ENABLED dan WORKSPACE_RUN_ENABLED).",
    );
  }

  const filter: Record<string, unknown> = {
    userId: input.userId,
    sessionId: input.sessionId,
    status: "active",
  };
  if (input.workspaceId) filter._id = input.workspaceId;

  const workspace = await WorkspaceModel.findOne(filter)
    .select({ _id: 1, hardExpiresAt: 1 })
    .lean();

  if (!workspace) {
    throw new AppError(
      "WORKSPACE_NOT_ACTIVE",
      409,
      "Workspace tidak aktif untuk sesi ini.",
    );
  }

  const idempotencyKey =
    input.idempotencyKey?.trim() ||
    `${String(input.sessionId)}:${input.turnId ?? input.runId ?? input.profile}:${randomUUID()}`;

  if (input.reuseActiveForTurn && input.turnId) {
    const active = await WorkspaceJobModel.findOne({
      userId: input.userId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      status: { $in: ["queued", "running", "cancelling"] },
    }).lean();
    if (active) {
      return toPayload(active as IWorkspaceJob & { _id: Types.ObjectId });
    }
  }

  const now = new Date();
  try {
    const job = await WorkspaceJobModel.create({
      userId: input.userId,
      sessionId: input.sessionId,
      workspaceId: workspace._id,
      turnId: input.turnId ?? null,
      runId: input.runId ?? null,
      idempotencyKey,
      inputVersion: input.inputVersion ?? null,
      profile: input.profile,
      status: "queued",
      attempts: 0,
      fence: 0,
      queuedAt: now,
      hardExpiresAt: workspace.hardExpiresAt,
      timedOut: false,
      aborted: false,
      truncated: false,
      stdout: "",
      stderr: "",
      logs: [],
      logTruncated: false,
    });
    return toPayload(job.toObject() as IWorkspaceJob & { _id: Types.ObjectId });
  } catch (err: unknown) {
    if ((err as { code?: number }).code === 11000) {
      const existing = await WorkspaceJobModel.findOne({
        userId: input.userId,
        idempotencyKey,
      }).lean();
      if (existing) {
        return toPayload(existing as IWorkspaceJob & { _id: Types.ObjectId });
      }
    }
    throw err;
  }
}

export async function getWorkspaceJobForUser(
  jobId: Types.ObjectId,
  userId: Types.ObjectId,
): Promise<IWorkspaceJob & { _id: Types.ObjectId }> {
  const job = await WorkspaceJobModel.findOne({ _id: jobId, userId }).lean();
  if (!job) throw AppError.notFound();
  await ensureSessionOwned(userId, job.sessionId);
  return job as IWorkspaceJob & { _id: Types.ObjectId };
}

export async function cancelWorkspaceJob(input: {
  jobId: Types.ObjectId;
  userId: Types.ObjectId;
}): Promise<WorkspaceJobPayload> {
  const job = await getWorkspaceJobForUser(input.jobId, input.userId);
  if (isTerminal(job.status)) return toPayload(job);

  const now = new Date();

  // Dua update bersyarat berurutan: aman bila job diklaim di tengah jalan.
  await WorkspaceJobModel.updateOne(
    { _id: job._id, userId: input.userId, status: "queued" },
    {
      $set: {
        status: "cancelled",
        ok: false,
        cancelledAt: now,
        finishedAt: now,
        cancelRequestedAt: now,
        error: {
          code: "WORKSPACE_JOB_CANCELLED",
          message: "Job dibatalkan sebelum mulai.",
        },
      },
    },
  );
  await WorkspaceJobModel.updateOne(
    { _id: job._id, userId: input.userId, status: "running" },
    { $set: { status: "cancelling", cancelRequestedAt: now } },
  );

  const fresh = await WorkspaceJobModel.findById(job._id).lean();
  if (!fresh) throw AppError.notFound();
  return toPayload(fresh as IWorkspaceJob & { _id: Types.ObjectId });
}

export async function cancelWorkspaceJobsForTurn(input: {
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  turnId?: string;
  runId?: string;
}): Promise<{ cancelledQueued: number; cancellingRunning: number }> {
  await ensureSessionOwned(input.userId, input.sessionId);
  const now = new Date();
  const base: Record<string, unknown> = {
    userId: input.userId,
    sessionId: input.sessionId,
    $or: [
      ...(input.turnId ? [{ turnId: input.turnId }] : []),
      ...(input.runId ? [{ runId: input.runId }] : []),
    ],
  };
  if (!input.turnId && !input.runId) {
    return { cancelledQueued: 0, cancellingRunning: 0 };
  }

  const queued = await WorkspaceJobModel.updateMany(
    { ...base, status: "queued" },
    {
      $set: {
        status: "cancelled",
        ok: false,
        cancelledAt: now,
        finishedAt: now,
        cancelRequestedAt: now,
        error: {
          code: "WORKSPACE_JOB_CANCELLED",
          message: "Job dibatalkan oleh stop turn.",
        },
      },
    },
  );

  const running = await WorkspaceJobModel.updateMany(
    { ...base, status: "running" },
    { $set: { status: "cancelling", cancelRequestedAt: now } },
  );

  return {
    cancelledQueued: queued.modifiedCount ?? 0,
    cancellingRunning: running.modifiedCount ?? 0,
  };
}

/**
 * Phase 2 — stop chat untuk satu turn. Pemetaan dilakukan lewat receipt:
 * `workspace_check` memakai `turnId = String(assistantId)`, sedangkan
 * stop request memegang `requestId` (= `TurnReceipt._id`). Resolve
 * `assistantId` dari receipt agar `cancelWorkspaceJobsForTurn` tidak
 * memakai semua job sesi. Idempoten: bila receipt tidak ditemukan,
 * mengembalikan zero-count dan tidak menyentuh job mana pun.
 */
export async function cancelWorkspaceJobsForReceipt(input: {
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  requestId: string;
}): Promise<{ cancelledQueued: number; cancellingRunning: number }> {
  const receipt = await TurnReceiptModel.findOne({
    _id: input.requestId,
    sessionId: input.sessionId,
  })
    .select({ assistantId: 1 })
    .lean();
  if (!receipt) return { cancelledQueued: 0, cancellingRunning: 0 };
  return cancelWorkspaceJobsForTurn({
    userId: input.userId,
    sessionId: input.sessionId,
    turnId: String((receipt as { assistantId: Types.ObjectId }).assistantId),
  });
}

export interface WorkspaceTurnJobRow {
  id: string;
  profile: WorkspaceJobProfile;
  status: WorkspaceJobStatus;
  ok: boolean | null;
  exitCode: number | null;
  inputVersion: string | null;
  errorCode: string | null;
}

/** Phase 3 — job milik satu turn (owner-scoped) untuk keputusan check. */
export async function listWorkspaceJobsForTurn(input: {
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  turnId: string;
}): Promise<WorkspaceTurnJobRow[]> {
  const docs = await WorkspaceJobModel.find({
    userId: input.userId,
    sessionId: input.sessionId,
    turnId: input.turnId,
  })
    .select({
      profile: 1,
      status: 1,
      ok: 1,
      exitCode: 1,
      inputVersion: 1,
      error: 1,
    })
    .sort({ queuedAt: 1 })
    .limit(50)
    .lean();
  return docs.map((d) => ({
    id: String(d._id),
    profile: d.profile,
    status: d.status,
    ok: d.ok ?? null,
    exitCode: d.exitCode ?? null,
    inputVersion: d.inputVersion ?? null,
    errorCode: d.error?.code ?? null,
  }));
}

export async function getWorkspaceJobOutput(input: {
  jobId: Types.ObjectId;
  userId: Types.ObjectId;
  cursor?: number;
}): Promise<{
  status: WorkspaceJobStatus;
  nextCursor: number;
  done: boolean;
  events: Array<{
    seq: number;
    stream: "stdout" | "stderr";
    text: string;
    at: string;
  }>;
}> {
  const job = await getWorkspaceJobForUser(input.jobId, input.userId);
  const cursor =
    typeof input.cursor === "number" && Number.isFinite(input.cursor)
      ? Math.max(0, Math.floor(input.cursor))
      : 0;

  const events = (job.logs ?? [])
    .filter((entry) => entry.seq > cursor)
    .map((entry) => ({
      seq: entry.seq,
      stream: entry.stream,
      text: entry.text,
      at: entry.at.toISOString(),
    }));

  const nextCursor = events.length ? events[events.length - 1]!.seq : cursor;

  return {
    status: job.status,
    nextCursor,
    done: isTerminal(job.status),
    events,
  };
}

// ── Atomic claim + fencing ───────────────────────────────────────────────

// Primitive lock ada di dbLock.ts (dipakai juga oleh files dan close).

export async function claimNextWorkspaceJob(
  workerId: string,
  ms: number,
): Promise<HydratedDocument<IWorkspaceJob> | null> {
  const blocked: Types.ObjectId[] = [];

  for (let i = 0; i < 8; i += 1) {
    const now = new Date();
    const candidate = await WorkspaceJobModel.findOne({
      status: "queued",
      hardExpiresAt: { $gt: now },
      workspaceId: { $nin: blocked },
      $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }],
    })
      .sort({ queuedAt: 1 })
      .lean();

    if (!candidate) return null;

    const locked = await acquireWorkspaceLock(
      candidate.workspaceId,
      candidate._id,
      workerId,
      ms,
    );
    if (!locked) {
      blocked.push(candidate.workspaceId);
      continue;
    }

    // Lock kedaluwarsa bukan bukti container lama sudah berhenti.
    const unfinished = await WorkspaceJobModel.exists({
      workspaceId: candidate.workspaceId,
      status: { $in: ["running", "cancelling"] },
    });
    if (unfinished) {
      await releaseWorkspaceLock(
        candidate.workspaceId,
        candidate._id,
        workerId,
      );
      blocked.push(candidate.workspaceId);
      continue;
    }

    const job = await WorkspaceJobModel.findOneAndUpdate(
      { _id: candidate._id, status: "queued" },
      {
        $set: {
          status: "running",
          leaseOwner: workerId,
          leaseUntil: new Date(now.getTime() + ms),
          heartbeatAt: now,
          startedAt: now,
        },
        $inc: { attempts: 1, fence: 1 },
      },
      { returnDocument: "after" },
    );

    if (job) return job;

    await releaseWorkspaceLock(candidate.workspaceId, candidate._id, workerId);
    blocked.push(candidate.workspaceId);
  }

  return null;
}

export async function renewWorkspaceJobLease(
  jobId: Types.ObjectId,
  workspaceId: Types.ObjectId,
  workerId: string,
  fence: number,
  ms: number,
): Promise<boolean> {
  const now = new Date();
  const next = new Date(now.getTime() + ms);
  const res = await WorkspaceJobModel.updateOne(
    {
      _id: jobId,
      leaseOwner: workerId,
      fence,
      status: { $in: ["running", "cancelling"] },
    },
    {
      $set: {
        leaseUntil: next,
        heartbeatAt: now,
      },
    },
  );
  if ((res.modifiedCount ?? 0) === 0) return false;

  // Phase 2 — kunci workspace WAJIB diperpanjang bersamaan lease job.
  // Tanpa ini, lock WorkspaceJobLock bisa kedaluwarsa ketika job masih
  // hidup, dan worker lain dapat mengambil workspace yang sama
  // (write/patch/run bersamaan). Ownership diverifikasi (workspaceId,
  // jobId, leaseOwner) agar worker basi yang kehilangan fence tidak
  // memperpanjang lock yang sudah dipegang pemilik baru.
  const lock = await WorkspaceJobLockModel.updateOne(
    { workspaceId, jobId, leaseOwner: workerId },
    { $set: { leaseUntil: next } },
  );
  // Lock hilang = perlindungan hilang: eksekusi harus di-abort.
  return lock.matchedCount > 0;
}

// ── Output retention ─────────────────────────────────────────────────────

function trimLog(input: string): { text: string; truncated: boolean } {
  const max = logMaxBytes();
  const buf = Buffer.from(input, "utf8");
  if (buf.length <= max) return { text: input, truncated: false };
  return {
    text: `${buf.subarray(0, max).toString("utf8")}\n[truncated]\n`,
    truncated: true,
  };
}

function buildLogs(stdout: string, stderr: string, at: Date) {
  const out = trimLog(stdout);
  const err = trimLog(stderr);
  const logs = [];
  let seq = 1;
  if (out.text) {
    logs.push({ seq: seq++, stream: "stdout" as const, text: out.text, at });
  }
  if (err.text) {
    logs.push({ seq: seq++, stream: "stderr" as const, text: err.text, at });
  }
  return {
    stdout: out.text,
    stderr: err.text,
    logs: logs.slice(-logMaxEntries()),
    truncated: out.truncated || err.truncated,
  };
}

function failedResult(
  profile: WorkspaceJobProfile,
  code: string,
  message: string,
): WorkspaceRunResult {
  return {
    ok: false,
    exitCode: -1,
    stdout: "",
    stderr: message,
    timedOut: false,
    aborted: false,
    truncated: false,
    profile,
    containerName: "",
    durationMs: 0,
  };
}

export async function finalizeWorkspaceJob(
  job: HydratedDocument<IWorkspaceJob>,
  workerId: string,
  result: WorkspaceRunResult,
  abortReason: string | null,
): Promise<void> {
  const now = new Date();
  const logs = buildLogs(result.stdout, result.stderr, now);
  // Run yang di-abort tidak pernah dianggap sukses.
  const okFinal = result.ok && abortReason === null;
  const resultStatus: WorkspaceJobStatus =
    abortReason === "hard_ttl"
      ? "expired"
      : abortReason === "cancel"
        ? "cancelled"
        : okFinal
          ? "succeeded"
          : "failed";

  const errorCode =
    abortReason === "hard_ttl"
      ? "WORKSPACE_JOB_HARD_TTL"
      : abortReason === "cancel"
        ? "WORKSPACE_JOB_CANCELLED"
        : (abortReason ?? "WORKSPACE_RUN_FAILED");
  const error = okFinal
    ? null
    : { code: errorCode, message: logs.stderr || "Workspace run gagal." };
  const cancelledError = {
    code: "WORKSPACE_JOB_CANCELLED",
    message: "Job dibatalkan.",
  };
  const isCancelling = { $eq: ["$status", "cancelling"] };

  // $literal: teks berawalan "$" jangan dibaca sebagai field path.
  const pipeline: UpdateWithAggregationPipeline = [
    {
      $set: {
        status: { $cond: [isCancelling, "cancelled", resultStatus] },
        finishedAt: now,
        cancelledAt: { $cond: [isCancelling, now, "$cancelledAt"] },
        exitCode: result.exitCode,
        ok: { $cond: [isCancelling, false, okFinal] },
        timedOut: result.timedOut,
        aborted: result.aborted,
        truncated: result.truncated,
        stdout: { $literal: logs.stdout },
        stderr: { $literal: logs.stderr },
        logs: { $literal: logs.logs },
        logTruncated: logs.truncated,
        error: {
          $cond: [
            isCancelling,
            { $literal: cancelledError },
            { $literal: error },
          ],
        },
        leaseOwner: null,
        leaseUntil: null,
      },
    },
  ];

  const res = await WorkspaceJobModel.updateOne(
    {
      _id: job._id,
      leaseOwner: workerId,
      fence: job.fence,
      status: { $in: ["running", "cancelling"] },
    },
    pipeline,
    { updatePipeline: true },
  );

  if ((res.modifiedCount ?? 0) === 0) {
    logger.warn(
      { jobId: String(job._id), workerId, fence: job.fence },
      "workspace job finalize skipped: lease/fence lost",
    );
  }
}

async function executeWorkspaceJob(
  job: HydratedDocument<IWorkspaceJob>,
  workerId: string,
): Promise<void> {
  const ac = new AbortController();
  let abortReason: string | null = null;
  const abort = (reason: string): void => {
    if (!ac.signal.aborted) {
      abortReason ??= reason;
      ac.abort();
    }
  };

  const workspace = await WorkspaceModel.findOne({
    _id: job.workspaceId,
    status: "active",
  })
    .select({ _id: 1, hardExpiresAt: 1 })
    .lean();

  if (!workspace) {
    await finalizeWorkspaceJob(
      job,
      workerId,
      failedResult(
        job.profile,
        "WORKSPACE_NOT_ACTIVE",
        "Workspace tidak aktif.",
      ),
      "WORKSPACE_NOT_ACTIVE",
    );
    await releaseWorkspaceLock(job.workspaceId, job._id, workerId);
    return;
  }

  const hardRemaining = workspace.hardExpiresAt.getTime() - Date.now();
  if (hardRemaining <= 0) abort("hard_ttl");
  const hardTimer = setTimeout(
    () => abort("hard_ttl"),
    Math.max(0, hardRemaining),
  );
  hardTimer.unref?.();

  let heartbeatInFlight: Promise<void> | undefined;
  const heartbeatTimer = setInterval(() => {
    if (heartbeatInFlight) return;
    heartbeatInFlight = (async () => {
      try {
        const renewed = await renewWorkspaceJobLease(
          job._id,
          job.workspaceId,
          workerId,
          job.fence,
          leaseMs(),
        );
        if (!renewed) {
          abort("lease_lost");
          return;
        }

        const fresh = await WorkspaceJobModel.findOne({
          _id: job._id,
          leaseOwner: workerId,
          fence: job.fence,
        })
          .select({ status: 1, cancelRequestedAt: 1 })
          .lean();

        if (!fresh) {
          abort("lease_lost");
          return;
        }

        if (fresh.status === "cancelling" || fresh.cancelRequestedAt) {
          abort("cancel");
        }

        // Job aktif menahan idle TTL; hard TTL tetap dipaksa oleh timer.
        await heartbeatWorkspace(job.workspaceId);
        await touchWorkspaceActivity(job.sessionId);
      } catch (err) {
        logger.warn(
          { err, jobId: String(job._id) },
          "workspace job heartbeat failed",
        );
      } finally {
        heartbeatInFlight = undefined;
      }
    })();
  }, heartbeatMs());
  heartbeatTimer.unref?.();

  let result: WorkspaceRunResult;
  try {
    result = await runWorkspace({
      userId: job.userId,
      sessionId: job.sessionId,
      profile: job.profile,
      signal: ac.signal,
      jobId: String(job._id),
    });
  } catch (err: unknown) {
    // Pertahankan AppError.code asli (mis. WORKSPACE_RUN_UNAVAILABLE
    // saat Docker tidak tersedia) agar terminal record memberi sinyal
    // yang dapat dibedakan dari kegagalan test/typecheck biasa.
    const code =
      err instanceof AppError
        ? err.code
        : (((err as { code?: unknown }).code as string | undefined) ??
          "WORKSPACE_RUN_FAILED");
    result = failedResult(
      job.profile,
      code,
      err instanceof Error ? err.message : String(err),
    );
    abortReason ??= code;
  } finally {
    clearInterval(heartbeatTimer);
    clearTimeout(hardTimer);
    await heartbeatInFlight;
  }

  // Finalize/release WAJIB berjalan di finally: bila DB mati saat
  // finalize (mis. reconnect), proses tetap harus melepas lock supaya
  // recovery post-reconnect dapat menutup job tanpa mengeksekusi ulang.
  try {
    await finalizeWorkspaceJob(job, workerId, result, abortReason);
  } finally {
    await releaseWorkspaceLock(job.workspaceId, job._id, workerId).catch((err) => {
      logger.warn(
        { err, jobId: String(job._id) },
        "releaseWorkspaceLock failed",
      );
    });
  }
}

// ── Orphan containers & stale recovery ───────────────────────────────────

const docker = (args: string[]) => dockerCli(args, { timeoutMs: 10_000 });

/** true = dipastikan tidak ada container job ini yang tersisa. */
async function killWorkspaceContainersForJob(jobId: string): Promise<boolean> {
  const listed = await docker([
    "ps",
    "-aq",
    "--filter",
    `label=renschat.workspace.job=${jobId}`,
  ]);
  // Host tanpa Docker CLI tidak mungkin menjalankan container lokal.
  if (listed.missing) return true;
  if (listed.code !== 0) return false;
  const ids = listed.stdout.split(/\s+/).filter(Boolean);
  if (ids.length === 0) return true;
  return (await docker(["rm", "-f", ...ids])).code === 0;
}

/**
 * Phase 2 — best-effort kill semua container workspace milik satu sesi.
 * Label `renschat.workspace.session` dipasang oleh runner. Berguna saat
 * close/stop harus memastikan tidak ada writer yang masih berjalan.
 * Tidak error bila Docker tidak tersedia; pemanggil tetap dapat menunggu
 * lewat `waitForSessionJobsStopped`.
 */
export async function killWorkspaceContainersForSession(
  sessionId: Types.ObjectId,
): Promise<void> {
  try {
    const listed = await docker([
      "ps",
      "-aq",
      "--filter",
      "label=renschat.workspace.job",
    ]);
    const ids = listed.stdout.split(/\s+/).filter(Boolean);
    if (ids.length === 0) return;
    for (const id of ids) {
      try {
        const inspected = await docker([
          "inspect",
          "--format",
          '{{ index .Config.Labels "renschat.workspace.session" }}',
          id,
        ]);
        const labelSession = inspected.stdout.trim();
        if (labelSession === String(sessionId)) {
          await docker(["rm", "-f", id]);
        }
      } catch {
        // inspect/rm gagal: biarkan recovery berikutnya yang
        // membersihkan.
      }
    }
  } catch {
    // Docker tidak tersedia — bukan error dari perspektif stop.
  }
}

/**
 * Phase 2 — tunggu sampai semua job sesi ini keluar dari
 * running/cancelling. Timeout wajib; pemanggil (stop hook) tidak boleh
 * menggantung shutdown lebih lama dari bound. Bila timeout, hanya
 * warning — `finalizeClose` tetap dijalankan agar workspace tidak
 * tertinggal closing permanen.
 */
export async function waitForSessionJobsStopped(
  sessionId: Types.ObjectId,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const active = await WorkspaceJobModel.countDocuments({
      sessionId,
      status: { $in: ["running", "cancelling"] },
    });
    if (active === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  logger.warn(
    { sessionId: String(sessionId), timeoutMs },
    "waitForSessionJobsStopped timed out; container may still be running",
  );
}

export async function reconcileOrphanWorkspaceContainers(): Promise<void> {
  try {
    const listed = await docker([
      "ps",
      "-aq",
      "--filter",
      "label=renschat.workspace.job",
    ]);
    const ids = listed.stdout.split(/\s+/).filter(Boolean);
    for (const id of ids) {
      const inspected = await docker([
        "inspect",
        "--format",
        '{{ index .Config.Labels "renschat.workspace.job" }}',
        id,
      ]);
      const jobId = inspected.stdout.trim();
      if (!jobId) {
        await docker(["rm", "-f", id]);
        continue;
      }

      const job = await WorkspaceJobModel.findById(jobId)
        .select({ status: 1, leaseUntil: 1 })
        .lean();
      const healthy =
        job &&
        (job.status === "running" || job.status === "cancelling") &&
        job.leaseUntil &&
        job.leaseUntil.getTime() > Date.now();

      if (!healthy) await docker(["rm", "-f", id]);
    }
  } catch (err) {
    logger.warn({ err }, "reconcileOrphanWorkspaceContainers failed");
  }
}

const recoveryOwner = `workspace-recovery-${process.pid}-${randomUUID()}`;

export async function recoverStaleWorkspaceJobs(): Promise<void> {
  const now = new Date();

  for (let i = 0; i < 50; i += 1) {
    // Claim atomik + fence baru SEBELUM menyentuh container.
    const job = await WorkspaceJobModel.findOneAndUpdate(
      {
        status: { $in: ["running", "cancelling"] },
        leaseUntil: { $lt: now },
      },
      {
        $set: {
          leaseOwner: recoveryOwner,
          leaseUntil: new Date(Date.now() + leaseMs()),
        },
        $inc: { fence: 1 },
      },
      { returnDocument: "after" },
    ).lean();
    if (!job) break;

    await WorkspaceJobLockModel.updateOne(
      { workspaceId: job.workspaceId, jobId: job._id },
      { $set: { leaseOwner: recoveryOwner, leaseUntil: job.leaseUntil } },
    );

    const stopped = await killWorkspaceContainersForJob(String(job._id));
    if (!stopped && job.hardExpiresAt > now) {
      // Dicoba lagi setelah lease claim habis.
      logger.warn(
        { jobId: String(job._id) },
        "stale container not confirmed stopped",
      );
      continue;
    }

    const cancelled = Boolean(job.cancelRequestedAt);
    await WorkspaceJobModel.updateOne(
      { _id: job._id, leaseOwner: recoveryOwner, fence: job.fence },
      {
        $set: {
          status: cancelled ? "cancelled" : "expired",
          ok: false,
          finishedAt: now,
          cancelledAt: cancelled ? now : null,
          error: {
            code: cancelled
              ? "WORKSPACE_JOB_CANCELLED"
              : "WORKSPACE_JOB_WORKER_LOST",
            message: cancelled
              ? "Job dibatalkan; worker sebelumnya hilang."
              : "Worker hilang; eksekusi tidak di-replay.",
          },
          leaseOwner: null,
          leaseUntil: null,
        },
      },
    );
    await releaseWorkspaceLock(job.workspaceId, job._id, recoveryOwner);
  }

  await WorkspaceJobModel.updateMany(
    { status: "queued", hardExpiresAt: { $lt: now } },
    {
      $set: {
        status: "expired",
        ok: false,
        finishedAt: now,
        error: {
          code: "WORKSPACE_JOB_HARD_TTL",
          message: "Hard TTL workspace tercapai sebelum job mulai.",
        },
      },
    },
  );

  // Queue timeout: queued yang menunggu lebih lama dari batas
  // terkonfigurasi (default 120 s) expired TANPA replay — kita tidak
  // dapat menjamin job belum punya side effect parsial, jadi replay
  // dilarang. `hardExpiresAt` di atas sudah menangani job yang hard TTL
  // workspace-nya habis; di sini hanya yang workspace masih punya sisa
  // waktu tetapi antreannya basi.
  const queueMaxWaitMs = numEnv("WORKSPACE_JOB_QUEUE_MAX_WAIT_MS", 120_000);
  const queueCutoff = new Date(now.getTime() - queueMaxWaitMs);
  await WorkspaceJobModel.updateMany(
    {
      status: "queued",
      queuedAt: { $lt: queueCutoff },
      hardExpiresAt: { $gte: now },
    },
    {
      $set: {
        status: "expired",
        ok: false,
        finishedAt: now,
        error: {
          code: "WORKSPACE_JOB_QUEUE_TIMEOUT",
          message: "Job antre melewati batas tanpa worker; tidak di-replay.",
        },
      },
    },
  );

  const held = await WorkspaceJobModel.distinct("workspaceId", {
    status: { $in: ["running", "cancelling"] },
  });
  await WorkspaceJobLockModel.deleteMany({
    leaseUntil: { $lt: now },
    workspaceId: { $nin: held },
  });
}

/** Recovery periodik, single-flight, terpisah dari tick eksekusi. */
export function startWorkspaceJobRecovery(): { stop: () => void } {
  let inFlight = false;
  const run = async (): Promise<void> => {
    if (inFlight) return;
    inFlight = true;
    try {
      await recoverStaleWorkspaceJobs();
    } catch (err) {
      logger.warn({ err }, "workspace job recovery failed");
    } finally {
      inFlight = false;
    }
  };
  void run();
  const timer = setInterval(
    () => void run(),
    env.WORKSPACE_JOB_RECOVERY_INTERVAL_MS,
  );
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

// ── Worker loop ──────────────────────────────────────────────────────────

let workerTimer: ReturnType<typeof setInterval> | null = null;
let workerBusy = false;
let workerStopped = false;
let workerRecovery: { stop: () => void } | null = null;
const workerId = `workspace-job-${process.pid}-${randomUUID()}`;

async function tick(): Promise<void> {
  if (workerBusy || workerStopped) return;
  workerBusy = true;
  try {
    let job: HydratedDocument<IWorkspaceJob> | null;
    while (
      !workerStopped &&
      (job = await claimNextWorkspaceJob(workerId, leaseMs()))
    ) {
      await executeWorkspaceJob(job, workerId);
    }
  } catch (err) {
    logger.error({ err }, "workspace job worker tick failed");
  } finally {
    workerBusy = false;
  }
}

export function startWorkspaceJobWorker(): void {
  if (workerTimer) return;
  workerStopped = false;
  void reconcileOrphanWorkspaceContainers();
  workerRecovery = startWorkspaceJobRecovery();
  workerTimer = setInterval(() => void tick(), pollMs());
  workerTimer.unref?.();
  logger.info({ workerId }, "workspace job worker started");
}

export async function stopWorkspaceJobWorker(): Promise<void> {
  workerStopped = true;
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
  workerRecovery?.stop();
  workerRecovery = null;
  while (workerBusy) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  logger.info({ workerId }, "workspace job worker stopped");
}
