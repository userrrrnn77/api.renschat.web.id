// src/services/chat/workspaceTurnPolicy.ts
//
// Phase 3 — kebijakan per-turn untuk tool workspace. Modul ini murni
// (tanpa I/O, tanpa Mongo) supaya mudah dites. Tool memasok daftar job
// turn dari DB; guard menjaga kegagalan identik / infra dalam satu turn.
import { createHash } from "node:crypto";

export const MAX_REPAIR_CYCLES = 2;
/** Sentinel di allowlist: workspace aktif → create_file disembunyikan. */
export const WORKSPACE_EXCLUSIVE_FLAG = "__workspace_exclusive__";
export const WORKSPACE_INFRA_CODES: ReadonlySet<string> = new Set([
  "WORKSPACE_INFRA_ERROR",
  "WORKSPACE_BOOTSTRAP_FAILED",
]);

export type WorkspaceStopReason = "pending" | "infra" | "limit";
export interface WorkspaceStop {
  reason: WorkspaceStopReason;
  summary: string;
}

const READ_ONLY_AFTER_STOP: ReadonlySet<string> = new Set([
  "workspace_list",
  "workspace_read",
  "workspace_diff",
  "workspace_publish",
  "workspace_export_zip",
]);

/** Call sisa dalam batch yang sama setelah turn ditutup secara eksplisit. */
export function isWorkspaceCallBlockedAfterStop(
  name: string,
  reason: WorkspaceStopReason,
): boolean {
  if (reason === "infra") return true;
  return !READ_ONLY_AFTER_STOP.has(name);
}

// ── Job view & keputusan check ───────────────────────────────────────────
export interface TurnJobView {
  id: string;
  profile: "test" | "typecheck";
  status:
    | "queued"
    | "running"
    | "cancelling"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "expired";
  ok: boolean | null;
  exitCode: number | null;
  inputVersion: string | null;
  errorCode: string | null;
}

const ACTIVE: ReadonlySet<string> = new Set(["queued", "running", "cancelling"]);

/** Infra = cancelled/expired atau failed dengan kode selain assertion biasa. */
export function isInfraJob(j: TurnJobView): boolean {
  if (j.status === "cancelled" || j.status === "expired") return true;
  return (
    j.status === "failed" &&
    !!j.errorCode &&
    j.errorCode !== "WORKSPACE_RUN_FAILED"
  );
}

export function countRealFailures(jobs: readonly TurnJobView[]): number {
  return jobs.filter((j) => j.status === "failed" && !isInfraJob(j)).length;
}

/** Sisa siklus perbaikan setelah `failures` check gagal (initial + 2). */
export function repairsRemaining(failures: number): number {
  return Math.max(0, MAX_REPAIR_CYCLES + 1 - failures);
}

export type CheckDecision =
  | { action: "enqueue" }
  | { action: "reuse_pending"; job: TurnJobView }
  | { action: "reuse_success"; job: TurnJobView }
  | {
      action: "block";
      code: string;
      message: string;
      stop?: WorkspaceStopReason;
      failedChecks: number;
      remaining: number;
    };

export function decideCheck(input: {
  profile: "test" | "typecheck";
  inputVersion: string;
  jobs: readonly TurnJobView[];
}): CheckDecision {
  const { profile, inputVersion, jobs } = input;
  const failures = countRealFailures(jobs);
  const remaining = repairsRemaining(failures);

  const pending = jobs.find((j) => ACTIVE.has(j.status));
  if (pending) return { action: "reuse_pending", job: pending };

  const same = jobs.filter(
    (j) => j.profile === profile && j.inputVersion === inputVersion,
  );
  const done = same.find((j) => j.status === "succeeded" && j.ok === true);
  if (done) return { action: "reuse_success", job: done };

  if (jobs.some(isInfraJob)) {
    return {
      action: "block",
      code: "WORKSPACE_CHECK_INFRA",
      message:
        "Runner/infrastruktur workspace bermasalah pada turn ini; check tidak diulang.",
      stop: "infra",
      failedChecks: failures,
      remaining,
    };
  }
  if (failures > MAX_REPAIR_CYCLES) {
    return {
      action: "block",
      code: "WORKSPACE_MAX_FIX_ATTEMPTS",
      message: `Batas ${MAX_REPAIR_CYCLES} siklus perbaikan tercapai.`,
      stop: "limit",
      failedChecks: failures,
      remaining: 0,
    };
  }
  if (same.some((j) => j.status === "failed")) {
    return {
      action: "block",
      code: "WORKSPACE_CHECK_NO_SOURCE_CHANGE",
      message:
        "Check gagal pada source yang sama. Ubah source lewat write/patch yang berhasil sebelum check ulang.",
      failedChecks: failures,
      remaining,
    };
  }
  return { action: "enqueue" };
}

// ── Validasi input & versi (dihitung server) ─────────────────────────────
const TEST_FILE_RE = /(?:^|\/)[^/]*\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const TS_FILE_RE = /\.[cm]?tsx?$/i;

export function validateCheckInput(
  profile: "test" | "typecheck",
  files: ReadonlyArray<{ path: string }>,
): { code: string; message: string } | null {
  if (files.length === 0) {
    return {
      code: "WORKSPACE_EMPTY",
      message: "Workspace kosong. Tulis source dan test lebih dulu.",
    };
  }
  if (profile === "test" && !files.some((f) => TEST_FILE_RE.test(f.path))) {
    return {
      code: "WORKSPACE_NO_TEST_INPUT",
      message: "Tidak ada file test (*.test.ts / *.spec.ts) di workspace.",
    };
  }
  if (profile === "typecheck" && !files.some((f) => TS_FILE_RE.test(f.path))) {
    return {
      code: "WORKSPACE_NO_TEST_INPUT",
      message: "Tidak ada file TypeScript di workspace untuk typecheck.",
    };
  }
  return null;
}

export function computeInputVersion(
  files: ReadonlyArray<{ path: string; revision: string }>,
): string {
  const h = createHash("sha256");
  for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    h.update(`${f.path}\0${f.revision}\n`);
  }
  return h.digest("hex").slice(0, 16);
}

// ── Ringkasan deterministik ──────────────────────────────────────────────
export function pendingSummary(profile: string, jobId: string): string {
  return `Check ${profile} sedang berjalan (job ${jobId}). Hasilnya belum diketahui, jadi belum bisa dinyatakan lulus atau gagal. Job tetap berjalan; pantau statusnya di panel aktivitas.`;
}
export function infraSummary(code: string): string {
  return `Workspace tidak dapat dipakai saat ini (kode ${code}). Upaya dihentikan agar tidak berulang; tidak ada klaim file/test berhasil. Coba lagi nanti.`;
}
export function limitSummary(profile: string, exitCode: number | null): string {
  return `Check ${profile} masih gagal setelah ${MAX_REPAIR_CYCLES} siklus perbaikan${
    exitCode !== null ? ` (exit code ${exitCode})` : ""
  }. Perbaikan dihentikan; lihat log pada panel aktivitas.`;
}

// ── Guard per turn ───────────────────────────────────────────────────────
const MAX_CAS_CONFLICTS = 4;
const GUARD_TTL_MS = 60 * 60_000;
const SIG_EXEMPT: ReadonlySet<string> = new Set(["workspace_check"]);
/** Penolakan check yang tidak akan berubah sebelum ada mutasi workspace. */
const CHECK_REPEAT_CODES: ReadonlySet<string> = new Set([
  "WORKSPACE_EMPTY",
  "WORKSPACE_NO_TEST_INPUT",
  "WORKSPACE_CHECK_NO_SOURCE_CHANGE",
]);

export interface GuardBlock {
  code: string;
  message: string;
  stop?: boolean;
}

function signature(tool: string, args: unknown): string {
  let s: string;
  try {
    s = JSON.stringify(args ?? null);
  } catch {
    s = String(args);
  }
  return createHash("sha1").update(`${tool}\0${s}`).digest("hex");
}

export class WorkspaceTurnGuard {
  private infra: string | null = null;
  private epoch = 0;
  private cas = 0;
  private readonly failed = new Map<string, number>();

  get infraCode(): string | null {
    return this.infra;
  }

  check(tool: string, args: unknown): GuardBlock | null {
    if (this.infra) {
      return {
        code: "WORKSPACE_INFRA_STOP",
        message:
          "Workspace tidak tersedia pada turn ini; upaya workspace dihentikan.",
        stop: true,
      };
    }
    if (
      this.cas > MAX_CAS_CONFLICTS &&
      (tool === "workspace_write" || tool === "workspace_patch")
    ) {
      return {
        code: "WORKSPACE_CAS_RETRY_LIMIT",
        message: "Terlalu banyak konflik revisi; hentikan dan laporkan.",
      };
    }
    const at = this.failed.get(signature(tool, args));
    if (at !== undefined && at === this.epoch) {
      return {
        code: "WORKSPACE_REPEAT_NO_PROGRESS",
        message:
          "Argumen identik sudah gagal tanpa perubahan workspace. Ubah argumen atau pendekatan.",
      };
    }
    return null;
  }

  record(
    tool: string,
    args: unknown,
    res: { ok: boolean; errorCode?: string },
    mutates: boolean,
  ): void {
    if (res.ok) {
      if (mutates) this.epoch += 1;
      return;
    }
    const code = res.errorCode;
    if (code && WORKSPACE_INFRA_CODES.has(code)) this.infra = code;
    if (code === "WORKSPACE_FILE_CONFLICT") this.cas += 1;
    if (!SIG_EXEMPT.has(tool) || (code && CHECK_REPEAT_CODES.has(code))) {
      this.failed.set(signature(tool, args), this.epoch);
    }
  }
}

const guards = new Map<string, { guard: WorkspaceTurnGuard; at: number }>();

export function getTurnGuard(key: string, now = Date.now()): WorkspaceTurnGuard {
  for (const [k, v] of guards) {
    if (now - v.at > GUARD_TTL_MS) guards.delete(k);
  }
  let e = guards.get(key);
  if (!e) {
    e = { guard: new WorkspaceTurnGuard(), at: now };
    guards.set(key, e);
  }
  e.at = now;
  return e.guard;
}

export function resetTurnGuardsForTests(): void {
  guards.clear();
}