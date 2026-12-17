// backend/src/services/workspace/runner.ts
//
// Phase 2 — eksekusi Bun/TypeScript terisolasi.
//
// Reuse pola proteksi DockerSandboxRunner (video): create → start -a →
// rm -f di finally. Kontrak video tidak diubah.
//
// Kontrak workspace runner:
//   - Satu container sementara per run. Hapus di finally.
//   - Non-root (65534:65534), tanpa network, root read-only, tanpa
//     secret/socket Docker, hanya workdir workspace di-mount (rw).
//   - Limit CPU/RAM/PID. Deadline global + abort kills container +
//     anak proses.
//   - Default 1 run global (WORKSPACE_RUN_GLOBAL_CONCURRENCY=1).
//   - Docker tidak tersedia → AppError terstruktur (503).
//   - Sebelum eksekusi: cek kuota scratch. Bila host tidak mendukung
//     enforcement (docker tidak ada) → reject.
import { promises as fsp } from "node:fs";
import path from "node:path";
import { Types } from "mongoose";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { AppError } from "../../middleware/error.js";
import { WorkspaceModel } from "../../models/Workspace.js";
import { ensureSessionOwned } from "./lifecycle.js";
import { measureWorkspace, withWorkspaceLock } from "./files.js";
import { dockerCli } from "./dockerCli.js";

export type WorkspaceRunProfile = "test" | "typecheck";

export interface WorkspaceRunInput {
  workspaceId: Types.ObjectId;
  workdir: string; // absolute host path
  profile: WorkspaceRunProfile;
  signal?: AbortSignal;
  jobId?: string;
  /** Phase 2 — hanya dipakai untuk label `renschat.workspace.session`
   *  sehingga close/stop dapat menemukan container hidup tanpa harus
   *  join ke DB job dulu. */
  sessionId?: string;
  /**
   * Override per-run dari WORKSPACE_RUN_TIMEOUT_MS. Dipakai oleh test
   * untuk memicu kill-timer sebelum `bun test` di dalam container
   * menabrak timeout default 5000ms miliknya sendiri.
   */
  timeoutMs?: number;
}

export interface WorkspaceRunResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  profile: WorkspaceRunProfile;
  containerName: string;
  durationMs: number;
}

// ── Env helper ────────────────────────────────────────────────────────────
// Default tsconfig untuk profile `typecheck`. `tsc --noEmit` tanpa
// tsconfig akan exit 1 ("no inputs found"), jadi runner menulis berkas
// minimal bila belum ada. Berkas ini scratch dan ikut dibersihkan reaper.
const DEFAULT_TSCONFIG = JSON.stringify(
  {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "bundler",
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: [],
    },
    include: ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.jsx"],
    exclude: ["node_modules"],
  },
  null,
  2,
);

/** true = file default dibuat oleh run ini dan harus dihapus setelahnya. */
async function ensureTsconfig(workdir: string): Promise<boolean> {
  const p = path.join(workdir, "tsconfig.json");
  try {
    await fsp.access(p);
    return false;
  } catch {
    await fsp.writeFile(p, DEFAULT_TSCONFIG, { mode: 0o644 });
    return true;
  }
}

function enabled(): boolean {
  return Boolean(
    (env as unknown as Record<string, unknown>).WORKSPACE_RUN_ENABLED,
  );
}

function resolveRoot(): string {
  return path.resolve(env.WORKSPACE_ROOT);
}

function resolveWorkdirAbs(workdir: string): string {
  const root = resolveRoot();
  const abs = path.resolve(root, workdir);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new Error(`workdir escapes WORKSPACE_ROOT: ${workdir}`);
  }
  return abs;
}

// ── Semaphore global ──────────────────────────────────────────────────────
class Semaphore {
  private permits: number;
  private readonly waiting: Array<() => void> = [];
  constructor(permits: number) {
    this.permits = permits;
  }
  async acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    if (this.permits > 0) {
      this.permits -= 1;
      return true;
    }
    return new Promise<boolean>((resolve) => {
      const grant = (): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve(true);
      };
      const onAbort = (): void => {
        const index = this.waiting.indexOf(grant);
        if (index !== -1) this.waiting.splice(index, 1);
        resolve(false);
      };
      this.waiting.push(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.permits += 1;
  }
}
let globalSem: Semaphore | null = null;
function getSemaphore(): Semaphore {
  globalSem ??= new Semaphore(env.WORKSPACE_RUN_GLOBAL_CONCURRENCY);
  return globalSem;
}

// ── Docker availability (probe sekali) ────────────────────────────────────
let dockerAvailable: boolean | null = null;
async function isDockerAvailable(signal: AbortSignal): Promise<boolean> {
  if (dockerAvailable) return true;
  const res = await dockerCli(
    ["version", "--format", "{{.Server.Version}}"],
    { signal, timeoutMs: 10_000 },
  );
  // Hanya cache hasil sukses; daemon yang sempat mati boleh pulih.
  if (res.code === 0) dockerAvailable = true;
  return res.code === 0;
}

// Drain dan batas output ada di dockerCli.ts.

// ── Inti eksekusi container ───────────────────────────────────────────────
async function runContainerInner(
  input: WorkspaceRunInput,
): Promise<WorkspaceRunResult> {
  const startedAt = performance.now();
  const runId = crypto.randomUUID();
  const containerName = `renschat-workspace-run-${runId}`;
    const cmd =
    input.profile === "test" ? "bun test" : "tsc --noEmit";
  const maxOutput = env.WORKSPACE_RUN_MAX_OUTPUT_BYTES;

  // nobody (65534) harus bisa menulis di workdir yang di-mount.
  await fsp.chmod(input.workdir, 0o777).catch(() => {});

  // `tsc --noEmit` tanpa tsconfig exit 1 ("no inputs found"). Sediakan
  // tsconfig default bila belum ada.
  const createdTsconfig =
    input.profile === "typecheck" && (await ensureTsconfig(input.workdir));

  const args = [
    "create",
    "--name",
    containerName,
    "--label",
    "renschat.workspace.run=1",
    "--label",
    `renschat.workspace.workspace=${String(input.workspaceId)}`,
    ...(input.jobId
      ? ["--label", `renschat.workspace.job=${input.jobId}`]
      : []),
    ...(input.sessionId
      ? ["--label", `renschat.workspace.session=${input.sessionId}`]
      : []),
    "--network",
    "none",
    "--read-only",
    // `exec` diizinkan: Bun butuh mengeksekusi helper internal dari /tmp
    // pada beberapa versi. `nosuid,nodev` tetap dipertahankan.
    "--tmpfs",
    "/tmp:rw,size=64m,nosuid,nodev",
    "--shm-size",
    "64m",
    "--memory",
    env.WORKSPACE_RUN_MEMORY,
    "--cpus",
    String(env.WORKSPACE_RUN_CPUS),
    "--pids-limit",
    String(env.WORKSPACE_RUN_PIDS),
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--ulimit",
    "nofile=64:64",
    "-u",
    "65534:65534",
    "-v",
    `${input.workdir}:/work:rw`,
    "-w",
    "/work",
    "-e",
    "HOME=/tmp",
    "-e",
    "TMPDIR=/tmp",
    // Cache bun diarahkan ke /tmp agar root read-only tidak mengganggu.
    "-e",
    "XDG_CACHE_HOME=/tmp/.cache",
    "-e",
    "BUN_INSTALL_CACHE_DIR=/tmp/bun-cache",
    // PATH eksplisit: jangan bergantung pada ENV image bila ada layer
    // yang memodifikasi. `/usr/local/bin` berisi `bun` (dari image),
    // `/usr/local/bun/bin` berisi `tsc` (di-install saat build).
    "-e",
    "PATH=/usr/local/bun/bin:/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin",
    "-e",
    "NO_COLOR=1",
    "-e",
    `PROFILE=${input.profile}`,
    // Entrypoint oven/bun default: bila arg pertama bukan flag, `exec "$@"`.
    // Kita memakai `sh`, jadi entrypoint menjalankan `sh -c …` apa adanya.
    // Jangan override entrypoint — ia tidak menyentuh PATH.
    env.WORKSPACE_RUN_IMAGE,
    "sh",
    "-c",
    cmd,
  ];

  const opts = {
    maxBytes: maxOutput,
    ...(input.signal ? { signal: input.signal } : {}),
  };
  const finish = (
    exitCode: number,
    stdout: string,
    stderr: string,
    truncated: boolean,
  ): WorkspaceRunResult => ({
    ok: exitCode === 0,
    exitCode,
    stdout,
    stderr,
    timedOut: false,
    aborted: false,
    truncated,
    profile: input.profile,
    containerName,
    durationMs: Math.round(performance.now() - startedAt),
  });

  try {
    const created = await dockerCli(args, opts);
    if (input.signal?.aborted) return finish(-1, "", "", false);
    if (created.code !== 0) {
      logger.error(
        { createExit: created.code, createErr: created.stderr },
        "workspace runner: docker create failed",
      );
      throw new AppError(
        "WORKSPACE_RUN_UNAVAILABLE",
        503,
        "Workspace runner tidak tersedia di server ini.",
      );
    }
    const run = await dockerCli(["start", "-a", containerName], opts);
    return finish(run.code, run.stdout, run.stderr, run.truncated);
  } finally {
    if (createdTsconfig) {
      await fsp
        .rm(path.join(input.workdir, "tsconfig.json"), { force: true })
        .catch((err) => logger.warn({ err }, "default tsconfig cleanup failed"));
    }
    // Selalu hapus: create yang di-abort bisa tetap jadi di daemon.
    const removed = await dockerCli(["rm", "-f", containerName], {
      timeoutMs: 10_000,
    });
    if (removed.code !== 0 && !/no such container/i.test(removed.stderr)) {
      logger.warn(
        { containerName, stderr: removed.stderr },
        "workspace container cleanup failed",
      );
    }
  }
}

// ── Entry low-level (dipakai test) ────────────────────────────────────────
export async function runInWorkdir(
  input: WorkspaceRunInput,
): Promise<WorkspaceRunResult> {
  if (!enabled()) {
    throw new AppError(
      "WORKSPACE_RUN_DISABLED",
      503,
      "Workspace runner tidak aktif (WORKSPACE_RUN_ENABLED=false).",
    );
  }
  // Satu deadline untuk probe, antre semaphore, create, dan start.
  const startedAt = performance.now();
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(),
    input.timeoutMs ?? env.WORKSPACE_RUN_TIMEOUT_MS,
  );
  const signal = input.signal
    ? AbortSignal.any([input.signal, deadline.signal])
    : deadline.signal;
  const stopped = (partial?: WorkspaceRunResult): WorkspaceRunResult => ({
    ok: false,
    exitCode: -1,
    stdout: partial?.stdout ?? "",
    stderr: partial?.stderr ?? "",
    timedOut: input.signal?.aborted !== true,
    aborted: input.signal?.aborted === true,
    truncated: partial?.truncated ?? false,
    profile: input.profile,
    containerName: partial?.containerName ?? "",
    durationMs: Math.round(performance.now() - startedAt),
  });

  try {
    if (signal.aborted) return stopped();
    if (!(await isDockerAvailable(signal))) {
      if (signal.aborted) return stopped();
      throw new AppError(
        "WORKSPACE_RUN_UNAVAILABLE",
        503,
        "Docker tidak tersedia; workspace runner menolak eksekusi.",
      );
    }
    const sem = getSemaphore();
    if (!(await sem.acquire(signal))) return stopped();
    try {
      const res = await runContainerInner({ ...input, signal });
      return signal.aborted ? stopped(res) : res;
    } finally {
      sem.release();
    }
  } finally {
    clearTimeout(timer);
  }
}

// ── Entry DB-aware (production) ───────────────────────────────────────────
async function ensureScratchQuotaForRun(userId: Types.ObjectId): Promise<void> {
  const workspaces = await WorkspaceModel.find({
    userId,
    status: { $in: ["active", "closing"] },
  })
    .select({ workdir: 1 })
    .lean();
  let userBytes = 0;
  for (const w of workspaces) {
    try {
      const abs = resolveWorkdirAbs(w.workdir);
      const { bytes } = await measureWorkspace(abs);
      userBytes += bytes;
    } catch {
      // ignore
    }
  }
  if (userBytes > env.WORKSPACE_SCRATCH_USER_BYTES) {
    throw new AppError(
      "WORKSPACE_SCRATCH_QUOTA",
      429,
      `Scratch quota user terlampaui (${userBytes} > ${env.WORKSPACE_SCRATCH_USER_BYTES}).`,
    );
  }
  const globalAgg = await WorkspaceModel.aggregate<{ total: number }>([
    { $match: { status: { $in: ["active", "closing"] } } },
    { $group: { _id: null, total: { $sum: "$scratch.bytes" } } },
  ]);
  const globalBytes = globalAgg[0]?.total ?? 0;
  if (globalBytes > env.WORKSPACE_SCRATCH_GLOBAL_BYTES) {
    throw new AppError(
      "WORKSPACE_SCRATCH_QUOTA",
      429,
      `Scratch quota global terlampaui (${globalBytes} > ${env.WORKSPACE_SCRATCH_GLOBAL_BYTES}).`,
    );
  }
}

export async function runWorkspace(params: {
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  profile: WorkspaceRunProfile;
  signal?: AbortSignal;
  jobId?: string;
  /**
   * Phase 2 — override per-run. Dipakai job.ts untuk menyelaraskan
   * deadline job (lease + hard TTL) dengan deadline container.
   */
  timeoutMs?: number;
}): Promise<WorkspaceRunResult> {
  if (!enabled()) {
    throw new AppError(
      "WORKSPACE_RUN_DISABLED",
      503,
      "Workspace runner tidak aktif (WORKSPACE_RUN_ENABLED=false).",
    );
  }
  await ensureSessionOwned(params.userId, params.sessionId);
  const doc = await WorkspaceModel.findOne({
    userId: params.userId,
    sessionId: params.sessionId,
    status: "active",
  })
    .select({ _id: 1, workdir: 1 })
    .lean();
  if (!doc) {
    throw new AppError(
      "WORKSPACE_NOT_ACTIVE",
      409,
      "Workspace tidak aktif untuk sesi ini.",
    );
  }
  // Quota check SEBELUM menyentuh container (storage-level enforcement).
  await ensureScratchQuotaForRun(params.userId);
  const abs = resolveWorkdirAbs(doc.workdir);
  // Serialisasi terhadap mutasi file: diff akurat.
  return withWorkspaceLock(String(doc._id), () =>
    runInWorkdir({
      workspaceId: doc._id,
      workdir: abs,
      profile: params.profile,
      sessionId: String(params.sessionId),
      ...(params.signal ? { signal: params.signal } : {}),
      ...(params.jobId ? { jobId: params.jobId } : {}),
      ...(params.timeoutMs !== undefined
        ? { timeoutMs: params.timeoutMs }
        : {}),
    }),
  );
}
