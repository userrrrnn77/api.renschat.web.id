// src/services/tools/workspace.ts
//
// Phase 4 — tool AI untuk workspace scratch.
//
// Kontrak:
//   - Semua tool hanya aktif bila WORKSPACE_ENABLED=true DAN
//     WORKSPACE_RUN_ENABLED=true (check) / WORKSPACE_TOOLS_ENABLED=true
//     (default true bila WORKSPACE_ENABLED).
//   - Akses dari ctx: user harus memiliki sesi + workspace aktif.
//     Import hanya attachment milik sesi yang sama ATAU file project
//     milik user (dengan byte limit + nama aman).
//   - Scratch ≠ FileDoc: JANGAN persist scratch via create_file.
//     Tool create_file tetap menulis ke FileDoc generated.
//   - check menjalankan profil test/typecheck lewat jobs.ts. Bila job
//     belum selesai dalam budget sync, kembalikan status pending + jobId
//     dan JANGAN laporkan lulus/gagal. Hasil aktual dicek via API job.
//   - Maksimum 2 upaya perbaikan (failed check) per permintaan/turn.
//   - tool.start/end tepat satu kali per invocation: satu pemanggilan
//     run() = satu hasil.
import { z } from "zod";
import { Types } from "mongoose";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { FileDocModel } from "../../models/FileDoc.js";
import { SessionModel } from "../../models/Session.js";
import {
  registerTool as registerRawTool,
  errorResult,
  okResult,
} from "./registry.js";
import type { ToolContext, ToolDef, ToolResult } from "./registry.js";
import { sanitizeActivityOutput } from "../chat/activitySanitize.js";
import {
  WORKSPACE_INFRA_CODES,
  computeInputVersion,
  countRealFailures,
  decideCheck,
  getTurnGuard,
  infraSummary,
  limitSummary,
  pendingSummary,
  repairsRemaining,
  validateCheckInput,
  type TurnJobView,
} from "../chat/workspaceTurnPolicy.js";
import {
  WorkspaceFileConflictError,
  WorkspaceFileError,
  WorkspaceFileLimitError,
  WorkspaceFileNotFoundError,
  WorkspaceFilePathError,
  diffFiles,
  diffProposed,
  listFiles,
  patchFile,
  readFile,
  writeFile,
} from "../workspace/files.js";
import {
  enqueueWorkspaceJob,
  getWorkspaceJobForUser,
  listWorkspaceJobsForTurn,
} from "../workspace/jobs.js";
import {
  WorkspaceBootstrapError,
  WorkspaceDisabledError,
  WorkspaceForbiddenError,
  WorkspaceSessionNotFoundError,
  checkScratchQuota,
  createOrGetActiveWorkspace,
  ensureSessionOwned,
} from "../workspace/lifecycle.js";

// ── Flag helpers ─────────────────────────────────────────────────────────

function flags(): Record<string, unknown> {
  return env as unknown as Record<string, unknown>;
}
function toolsEnabled(): boolean {
  const f = flags();
  if (!f.WORKSPACE_ENABLED) return false;
  // Default: ikut WORKSPACE_ENABLED. Override eksplisit via
  // WORKSPACE_TOOLS_ENABLED=false untuk mematikan tool-nya saja.
  return f.WORKSPACE_TOOLS_ENABLED !== false;
}
function checkEnabled(): boolean {
  return toolsEnabled() && Boolean(flags().WORKSPACE_RUN_ENABLED);
}

export function isWorkspaceToolsEnabled(): boolean {
  return toolsEnabled();
}

export function isWorkspaceCheckEnabled(): boolean {
  return checkEnabled();
}

// ── Access + gating ──────────────────────────────────────────────────────

function preflight(
  ctx: ToolContext,
  opts?: { requireCheck?: boolean },
): ToolResult | null {
  if (!toolsEnabled()) {
    return errorResult(
      "WORKSPACE_TOOLS_DISABLED",
      "Tool workspace dinonaktifkan di server ini.",
    );
  }
  if (opts?.requireCheck && !checkEnabled()) {
    return errorResult(
      "WORKSPACE_CHECK_DISABLED",
      "Workspace runner dinonaktifkan (WORKSPACE_RUN_ENABLED=false).",
    );
  }
  if (ctx.abortSignal.aborted) {
    return errorResult("ABORTED", "Turn dibatalkan.");
  }
  return null;
}

const INFRA_ERRNO: ReadonlySet<string> = new Set([
  "EACCES",
  "EPERM",
  "EROFS",
  "ENOSPC",
  "EMFILE",
  "EIO",
  "ENOENT",
  "ENOTDIR",
]);

function mapFileError(err: unknown): ToolResult {
  if (err instanceof WorkspaceBootstrapError) {
    return errorResult(
      "WORKSPACE_BOOTSTRAP_FAILED",
      "Workspace tidak dapat disiapkan (direktori/izin/TTL).",
    );
  }
  if (
    err instanceof WorkspaceSessionNotFoundError ||
    err instanceof WorkspaceForbiddenError
  ) {
    return errorResult("WORKSPACE_FORBIDDEN", "Sesi tidak dapat diakses.");
  }
  if (err instanceof WorkspaceDisabledError) {
    return errorResult(
      "WORKSPACE_TOOLS_DISABLED",
      "Tool workspace dinonaktifkan di server ini.",
    );
  }
  const errno = (err as NodeJS.ErrnoException | null)?.code;
  if (typeof errno === "string" && /^E[A-Z0-9]+$/.test(errno)) {
    // Raw error (berisi path host) hanya masuk log server.
    logger.error({ err }, "workspace filesystem error");
    return errorResult(
      INFRA_ERRNO.has(errno)
        ? "WORKSPACE_INFRA_ERROR"
        : "WORKSPACE_FILE_ERROR",
      `Workspace tidak dapat ditulis/diakses (${errno}).`,
    );
  }
  if (err instanceof WorkspaceFileNotFoundError) {
    return errorResult("WORKSPACE_FILE_NOT_FOUND", err.message);
  }
  if (err instanceof WorkspaceFileConflictError) {
    return errorResult("WORKSPACE_FILE_CONFLICT", err.message, {
      hint: "Panggil workspace_read untuk mendapat revisi terbaru, lalu coba lagi.",
    });
  }
  if (err instanceof WorkspaceFileLimitError) {
    return errorResult("WORKSPACE_FILE_LIMIT", err.message);
  }
  if (err instanceof WorkspaceFilePathError) {
    return errorResult("WORKSPACE_FILE_PATH", err.message);
  }
  if (err instanceof WorkspaceFileError) {
    return errorResult("WORKSPACE_FILE_ERROR", err.message);
  }
  if (err instanceof Error) {
    return errorResult("WORKSPACE_INTERNAL_ERROR", err.message);
  }
  return errorResult("WORKSPACE_INTERNAL_ERROR", "Unknown workspace error");
}

// Phase 3 — bootstrap idempoten saat DISPATCH operasi workspace yang
// diizinkan (setelah Send). Ownership divalidasi, projectId dari sesi
// (bukan args model), dan workspace yang TTL-nya lewat ditolak.
export type WorkspaceBootstrapFn = (
  ctx: ToolContext,
) => Promise<{ workspaceId: Types.ObjectId }>;

async function defaultBootstrap(
  ctx: ToolContext,
): Promise<{ workspaceId: Types.ObjectId }> {
  await ensureSessionOwned(ctx.userId, ctx.sessionId);
  const session = await SessionModel.findOne({
    _id: ctx.sessionId,
    userId: ctx.userId,
  })
    .select({ projectId: 1 })
    .lean();
  if (!session) throw new WorkspaceSessionNotFoundError();
  const ws = await createOrGetActiveWorkspace({
    userId: ctx.userId,
    sessionId: ctx.sessionId,
    projectId: session.projectId ?? null,
    ownedBy: env.WORKER_ID ?? "api",
  });
  const now = Date.now();
  if (ws.hardExpiresAt.getTime() <= now || ws.idleExpiresAt.getTime() <= now) {
    throw new WorkspaceBootstrapError("workspace expired");
  }
  return { workspaceId: ws._id };
}

let bootstrapImpl: WorkspaceBootstrapFn = defaultBootstrap;
export function __setWorkspaceBootstrapForTests(
  fn: WorkspaceBootstrapFn | null,
): void {
  bootstrapImpl = fn ?? defaultBootstrap;
}

async function ensureActiveWorkspace(
  ctx: ToolContext,
): Promise<{ workspaceId: Types.ObjectId }> {
  return bootstrapImpl(ctx);
}

// ── Intent detection (dipakai coordinator) ───────────────────────────────

const HAS_WORKSPACE = /\b(workspace|scratch|sandbox)\b/i;
const HAS_CHECK =
  /\b(?:unit\s+test|test(?:nya)?|tes(?:nya)?|typecheck|tsc|bun\s+test|npm\s+test|vitest|jest)\b/i;
const HAS_CHECK_ACTION =
  /\b(?:jalankan|jalanin|eksekusi|run|check|cek|typecheck|tsc|vitest|jest|bun\s+test|npm\s+test)\b/i;
const HAS_EDIT =
  /\b(edit|ubah|tulis|write|create|buat|modif|patch|fix|perbaiki|refactor|implement)\b/i;
const HAS_CODE = /\b(code|kode|\.ts|\.tsx|\.js|\.jsx|typescript|tsx|jsx)\b/i;
const EXPLANATORY =
  /^\s*(?:jelaskan|jelasin|explain|apa\s+itu|what\s+is|kenapa|mengapa|bedanya|perbedaan)\b/i;

/**
 * Deteksi intent user yang MEMBUTUHKAN tool workspace.
 * Konservatif: hanya bila menyebut workspace/scratch secara eksplisit,
 * meminta test/typecheck yang benar-benar dieksekusi, atau minta edit code
 * (.ts/.tsx/.js/.jsx). Frasa penjelasan seperti "jelaskan unit test" dan
 * "tes TOEFL" bukan intent workspace.
 */
export function detectWorkspaceIntent(text: string | undefined): boolean {
  const raw = text?.trim();
  if (!raw) return false;
  if (HAS_WORKSPACE.test(raw)) return true;
  if (/\btoefl\b/i.test(raw)) return false;

  const explanatory = EXPLANATORY.test(raw);
  const explicitCheckAction = HAS_CHECK_ACTION.test(raw);
  const hasCheck = HAS_CHECK.test(raw);
  const hasEdit = HAS_EDIT.test(raw);
  const hasCode = HAS_CODE.test(raw);

  if (explanatory && !hasCode && !explicitCheckAction) return false;
  if (explicitCheckAction && hasCheck) return true;
  if (/\b(?:jalankan|jalanin|eksekusi|run)\s+(?:tes|test)(?:nya)?\b/i.test(raw)) {
    return true;
  }
  if (hasEdit && hasCode) return true;
  return false;
}

// Phase 3 — budget perbaikan kini diturunkan dari job turn di DB
// (workspaceTurnPolicy.decideCheck), bukan Map proses.

// ── Phase 5 — activity step emissions ────────────────────────────────────

type UpdateActivityFn = (patch: {
  subject?: string;
  command?: string;
  exitCode?: number | null;
  output?: string;
  jobId?: string;
  jobStatus?:
    | "queued"
    | "running"
    | "cancelling"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "expired"
    | "pending";
}) => void;

function emitStep(
  ctx: ToolContext,
  patch: Parameters<UpdateActivityFn>[0],
): void {
  const fn = (ctx as unknown as { updateActivity?: UpdateActivityFn })
    .updateActivity;
  if (!fn) return;
  try {
    fn(patch);
  } catch {
    // Activity emission must never break tool execution.
  }
}

// ── Head/tail log ────────────────────────────────────────────────────────

// ── Phase 3 — guard per turn + detail kegagalan ke activity ──────────────

const MUTATING_TOOLS: ReadonlySet<string> = new Set([
  "workspace_write",
  "workspace_patch",
  "workspace_import",
]);
const CHECK_OUTCOME_CODES: ReadonlySet<string> = new Set([
  "WORKSPACE_CHECK_FAILED",
  "WORKSPACE_CHECK_TERMINAL",
  "WORKSPACE_CHECK_PENDING",
  "WORKSPACE_CHECK_INFRA",
]);

function turnKey(ctx: ToolContext): string {
  return `${String(ctx.userId)}:${String(ctx.sessionId)}:${String(ctx.messageId)}`;
}

function failureDetail(res: ToolResult): string {
  try {
    const p = JSON.parse(res.content) as { error?: unknown; message?: unknown };
    const code =
      typeof p.error === "string" ? p.error : (res.errorCode ?? "ERROR");
    const msg = typeof p.message === "string" ? p.message : "";
    return sanitizeActivityOutput(msg ? `${code}: ${msg}` : code, 512);
  } catch {
    return sanitizeActivityOutput(res.errorCode ?? "ERROR", 512);
  }
}

function pendingResult(jobId: string, profile: string): ToolResult {
  return {
    ...errorResult("WORKSPACE_CHECK_PENDING", "Job check masih berjalan.", {
      status: "pending",
      jobId,
      profile,
      hint: "JANGAN laporkan lulus/gagal dan jangan enqueue ulang. Hasil aktual dipantau lewat status job.",
    }),
    workspaceStop: {
      reason: "pending",
      summary: pendingSummary(profile, jobId),
    },
  };
}

function registerTool(def: ToolDef): void {
  const inner = def.run;
  registerRawTool({
    ...def,
    async run(rawArgs, ctx) {
      if (!toolsEnabled() || ctx.abortSignal.aborted) {
        return inner(rawArgs, ctx);
      }
      const guard = getTurnGuard(turnKey(ctx));
      const blocked = guard.check(def.name, rawArgs);
      if (blocked) {
        emitStep(ctx, { output: sanitizeActivityOutput(blocked.message, 512) });
        const res = errorResult(blocked.code, blocked.message);
        return blocked.stop && guard.infraCode
          ? {
              ...res,
              workspaceStop: {
                reason: "infra" as const,
                summary: infraSummary(guard.infraCode),
              },
            }
          : res;
      }
      const res = await inner(rawArgs, ctx);
      guard.record(def.name, rawArgs, res, MUTATING_TOOLS.has(def.name));
      if (
        !res.ok &&
        !(
          def.name === "workspace_check" &&
          res.errorCode &&
          CHECK_OUTCOME_CODES.has(res.errorCode)
        )
      ) {
        emitStep(ctx, { output: failureDetail(res) });
      }
      if (
        !res.ok &&
        res.errorCode &&
        WORKSPACE_INFRA_CODES.has(res.errorCode) &&
        !res.workspaceStop
      ) {
        return {
          ...res,
          workspaceStop: {
            reason: "infra" as const,
            summary: infraSummary(res.errorCode),
          },
        };
      }
      return res;
    },
  });
}

function headTail(
  stdout: string,
  stderr: string,
  maxBytes = 2048,
): { head: string; tail: string; truncated: boolean } {
  const combined = [stdout, stderr].filter(Boolean).join("\n");
  if (combined.length <= maxBytes) {
    return { head: combined, tail: "", truncated: false };
  }
  const half = Math.floor(maxBytes / 2);
  return {
    head: combined.slice(0, half),
    tail: combined.slice(-half),
    truncated: true,
  };
}

// ── Schemas ──────────────────────────────────────────────────────────────

const ListSchema = z.object({
  under: z.string().max(256).optional(),
});

const ReadSchema = z.object({
  path: z.string().min(1).max(512),
  offset: z.number().int().min(0).optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(64 * 1024)
    .optional(),
});

const WriteSchema = z.object({
  path: z.string().min(1).max(512),
  content: z.string(),
  expectedRevision: z.string().min(1).max(64).nullable(),
});

const PatchOpSchema = z.object({
  find: z.string().min(1).max(8192),
  replace: z.string().max(64 * 1024),
});

const PatchSchema = z.object({
  path: z.string().min(1).max(512),
  ops: z.array(PatchOpSchema).min(1).max(20),
  expectedRevision: z.string().min(1).max(64),
});

const DiffSchema = z
  .object({
    a: z.string().min(1).max(512),
    b: z.string().min(1).max(512).optional(),
    proposed: z
      .string()
      .max(256 * 1024)
      .optional(),
  })
  .refine((v) => Boolean(v.b) !== Boolean(v.proposed), {
    message: "isi salah satu dari 'b' atau 'proposed'",
  });

const CheckSchema = z.object({
  profile: z.enum(["test", "typecheck"]),
  timeoutMs: z.number().int().min(5_000).max(300_000).optional(),
});

const ImportSchema = z.object({
  fileId: z.string().min(1).max(64),
  path: z.string().min(1).max(512).optional(),
});

// ── Tools ────────────────────────────────────────────────────────────────

registerTool({
  name: "workspace_list",
  kind: "workspace",
  description:
    "List file di workspace scratch (bukan FileDoc). Gunakan untuk inspeksi kode sebelum read/write. " +
    "JANGAN gunakan create_file untuk scratch; gunakan workspace_write.",
  schema: ListSchema,
  maxResultChars: 16 * 1024,
  async run(rawArgs, ctx) {
    const gated = preflight(ctx);
    if (gated) return gated;
    const args = ListSchema.parse(rawArgs ?? {});
    emitStep(ctx, {
      subject: args.under?.trim() || ".",
      command: "list",
    });
    try {
      await ensureActiveWorkspace(ctx);
      const all = await listFiles(ctx.userId, ctx.sessionId);
      const under = args.under?.trim();
      const filtered = under
        ? all.filter((f) => f.path === under || f.path.startsWith(`${under}/`))
        : all;
      return okResult(
        {
          count: filtered.length,
          files: filtered.map((f) => ({
            path: f.path,
            size: f.size,
            revision: f.revision,
            mtime: f.mtime,
          })),
        },
        16 * 1024,
      );
    } catch (err) {
      return mapFileError(err);
    }
  },
});

registerTool({
  name: "workspace_read",
  kind: "workspace",
  description:
    "Baca file teks dari workspace scratch. Kembalikan revision untuk dipakai di write/patch. " +
    "Bila perlu baca sebagian, gunakan offset/limit.",
  schema: ReadSchema,
  maxResultChars: 16 * 1024,
  async run(rawArgs, ctx) {
    const gated = preflight(ctx);
    if (gated) return gated;
    const args = ReadSchema.parse(rawArgs);
    emitStep(ctx, { subject: args.path, command: "read" });
    try {
      await ensureActiveWorkspace(ctx);
      const full = await readFile(ctx.userId, ctx.sessionId, args.path);
      const start = args.offset ?? 0;
      const end = start + (args.limit ?? full.content.length);
      const sliced =
        start === 0 && end >= full.content.length
          ? full.content
          : full.content.slice(start, end);
      return okResult(
        {
          path: args.path,
          revision: full.revision,
          size: full.size,
          mtime: full.mtime,
          offset: start,
          content: sliced,
          truncated: sliced.length < full.content.length,
        },
        16 * 1024,
      );
    } catch (err) {
      return mapFileError(err);
    }
  },
});

registerTool({
  name: "workspace_write",
  kind: "workspace",
  description:
    "Tulis file ke workspace scratch. Bila file baru, expectedRevision=null. " +
    "Bila mengedit file yang sudah ada, kirimkan revision yang didapat dari workspace_read. " +
    "JANGAN gunakan create_file untuk scratch; create_file menulis ke FileDoc permanen.",
  schema: WriteSchema,
  async run(rawArgs, ctx) {
    const gated = preflight(ctx);
    if (gated) return gated;
    const args = WriteSchema.parse(rawArgs);
    emitStep(ctx, { subject: args.path, command: "write" });
    try {
      await ensureActiveWorkspace(ctx);
      const result = await writeFile(
        ctx.userId,
        ctx.sessionId,
        args.path,
        args.content,
        args.expectedRevision,
      );
      return okResult({
        path: args.path,
        revision: result.revision,
        size: result.size,
      });
    } catch (err) {
      return mapFileError(err);
    }
  },
});

registerTool({
  name: "workspace_patch",
  kind: "workspace",
  description:
    "Patch file workspace dengan operasi find/replace. Setiap 'find' harus unik di file. " +
    "Kirim expectedRevision untuk CAS; bila mismatch, baca ulang via workspace_read.",
  schema: PatchSchema,
  async run(rawArgs, ctx) {
    const gated = preflight(ctx);
    if (gated) return gated;
    const args = PatchSchema.parse(rawArgs);
    emitStep(ctx, { subject: args.path, command: "patch" });
    try {
      await ensureActiveWorkspace(ctx);
      const result = await patchFile(
        ctx.userId,
        ctx.sessionId,
        args.path,
        args.ops,
        args.expectedRevision,
      );
      return okResult({
        path: args.path,
        revision: result.revision,
        size: result.size,
        applied: args.ops.length,
      });
    } catch (err) {
      return mapFileError(err);
    }
  },
});

registerTool({
  name: "workspace_diff",
  kind: "workspace",
  description:
    "Diff dua file workspace (a vs b) ATAU diff file workspace terhadap konten usulan (a vs proposed). " +
    "Gunakan sebelum menulis untuk melihat dampak perubahan.",
  schema: DiffSchema,
  maxResultChars: 8 * 1024,
  async run(rawArgs, ctx) {
    const gated = preflight(ctx);
    if (gated) return gated;
    const args = DiffSchema.parse(rawArgs);
    emitStep(ctx, {
      subject:
        args.b !== undefined ? `${args.a} → ${args.b}` : `${args.a} (proposed)`,
      command: "diff",
    });
    try {
      await ensureActiveWorkspace(ctx);
      const result =
        args.b !== undefined
          ? await diffFiles(ctx.userId, ctx.sessionId, args.a, args.b)
          : await diffProposed(
              ctx.userId,
              ctx.sessionId,
              args.a,
              args.proposed ?? "",
            );
      return okResult(
        {
          added: result.added,
          removed: result.removed,
          truncated: result.truncated,
          patch: result.patch,
        },
        8 * 1024,
      );
    } catch (err) {
      return mapFileError(err);
    }
  },
});

registerTool({
  name: "workspace_import",
  kind: "workspace",
  description:
    "Impor attachment milik sesi ini ATAU file project milik user ke workspace scratch sebagai file teks. " +
    "Hanya file teks (binary ditolak). Tunduk pada byte limit workspace dan kuota scratch user.",
  schema: ImportSchema,
  async run(rawArgs, ctx) {
    const gated = preflight(ctx);
    if (gated) return gated;
    if (!readFileBytesHook) {
      return errorResult(
        "WORKSPACE_IMPORT_UNAVAILABLE",
        "Storage reader belum diregistrasi (registerWorkspaceImportReader).",
      );
    }
    const args = ImportSchema.parse(rawArgs);
    emitStep(ctx, {
      subject: args.path?.trim() || "attachment",
      command: "import",
    });

    let fileId: Types.ObjectId;
    try {
      fileId = new Types.ObjectId(args.fileId);
    } catch {
      return errorResult("WORKSPACE_IMPORT_BAD_ID", "fileId tidak valid.");
    }

    const doc = await FileDocModel.findOne({
      _id: fileId,
      userId: ctx.userId,
      status: "ready",
      expired: { $ne: true },
    })
      .select({ _id: 1, name: 1, mime: 1, size: 1, sessionId: 1, projectId: 1 })
      .lean();

    if (!doc) {
      return errorResult(
        "WORKSPACE_IMPORT_NOT_FOUND",
        "File tidak ditemukan atau tidak dapat diakses.",
      );
    }

    const isSessionAttachment =
      doc.sessionId && String(doc.sessionId) === String(ctx.sessionId);
    const isProjectFile = doc.projectId != null;
    if (!isSessionAttachment && !isProjectFile) {
      return errorResult(
        "WORKSPACE_IMPORT_FORBIDDEN",
        "File bukan attachment sesi ini dan bukan file project.",
      );
    }

    if (!doc.mime.startsWith("text/") && !isProbablyTextMime(doc.mime)) {
      return errorResult(
        "WORKSPACE_IMPORT_UNSUPPORTED",
        `Import teks belum mendukung mime ${doc.mime}.`,
        { mime: doc.mime, size: doc.size },
      );
    }

    let buf: Buffer;
    try {
      buf = await readFileDocBytes(doc._id);
    } catch (err) {
      return errorResult(
        "WORKSPACE_IMPORT_READ_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    }

    try {
      await checkScratchQuota(ctx.userId, buf.length);
    } catch (err) {
      return errorResult(
        "WORKSPACE_SCRATCH_QUOTA",
        err instanceof Error ? err.message : String(err),
      );
    }

    const safeName = safeBasename(args.path?.trim() || doc.name || "file.txt");

    try {
      await ensureActiveWorkspace(ctx);
      const result = await writeFile(
        ctx.userId,
        ctx.sessionId,
        safeName,
        buf.toString("utf-8"),
        null,
      );
      return okResult({
        path: safeName,
        revision: result.revision,
        size: result.size,
        sourceFileId: String(doc._id),
      });
    } catch (err) {
      return mapFileError(err);
    }
  },
});

// ── check: sync wait + pending fallback ──────────────────────────────────

const CHECK_TIMEOUT_TEST_MS = 45_000;
const CHECK_TIMEOUT_TYPECHECK_MS = 90_000;
const CHECK_POLL_MS = 500;

registerTool({
  name: "workspace_check",
  kind: "workspace",
  description:
    "Jalankan test/typecheck di workspace lewat job queue. Untuk hasil cepat, tool menunggu sebentar. " +
    "Bila belum selesai, kembalikan jobId + status pending — JANGAN klaim lulus/gagal, akhiri turn, " +
    "dan tampilkan hasil aktual lewat status job (GET /api/jobs/workspace/:id/output). " +
    "Maksimum 2 upaya perbaikan per permintaan; setiap failed check memakan satu upaya.",
  schema: CheckSchema,
  async run(rawArgs, ctx) {
    const gated = preflight(ctx, { requireCheck: true });
    if (gated) return gated;

    const args = CheckSchema.parse(rawArgs);

    const timeoutMs =
      args.timeoutMs ??
      (args.profile === "test"
        ? CHECK_TIMEOUT_TEST_MS
        : CHECK_TIMEOUT_TYPECHECK_MS);

    let workspaceId: Types.ObjectId;
    try {
      ({ workspaceId } = await ensureActiveWorkspace(ctx));
    } catch (err) {
      return mapFileError(err);
    }

    // Phase 3 — input check dihitung server dari isi workspace.
    let wsFiles: Awaited<ReturnType<typeof listFiles>>;
    try {
      wsFiles = await listFiles(ctx.userId, ctx.sessionId);
    } catch (err) {
      return mapFileError(err);
    }
    const invalid = validateCheckInput(args.profile, wsFiles);
    if (invalid) return errorResult(invalid.code, invalid.message);
    const inputVersion = computeInputVersion(wsFiles);
    const turnId = String(ctx.messageId);

    let turnJobs: TurnJobView[];
    try {
      turnJobs = await listWorkspaceJobsForTurn({
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        turnId,
      });
    } catch (err) {
      return errorResult(
        "WORKSPACE_CHECK_STATE_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    }

    const decision = decideCheck({
      profile: args.profile,
      inputVersion,
      jobs: turnJobs,
    });
    const cmd = args.profile === "test" ? "bun test" : "tsc --noEmit";
    if (decision.action === "reuse_pending") {
      emitStep(ctx, {
        subject: decision.job.profile,
        command: cmd,
        jobId: decision.job.id,
        jobStatus: "pending",
      });
      return pendingResult(decision.job.id, decision.job.profile);
    }
    if (decision.action === "reuse_success") {
      return okResult({
        profile: args.profile,
        jobId: decision.job.id,
        status: "succeeded",
        exitCode: decision.job.exitCode,
        reused: true,
      });
    }
    if (decision.action === "block") {
      emitStep(ctx, {
        command: cmd,
        output: `${decision.code}: ${decision.message}`,
      });
      const res = errorResult(decision.code, decision.message, {
        failedChecks: decision.failedChecks,
        remaining: decision.remaining,
      });
      if (!decision.stop) return res;
      return {
        ...res,
        workspaceStop: {
          reason: decision.stop,
          summary:
            decision.stop === "infra"
              ? infraSummary(decision.code)
              : limitSummary(args.profile, null),
        },
      };
    }

    // Key stabil: owner/workspace/turn/profile/versi input. Retry model
    // atau replay pada versi yang sama → job yang sama (unique index DB).
    const idempotencyKey = `ws-check:${String(ctx.userId)}:${String(workspaceId)}:${turnId}:${args.profile}:${inputVersion}`;
    let job;
    try {
      job = await enqueueWorkspaceJob({
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        workspaceId,
        profile: args.profile,
        turnId,
        idempotencyKey,
        inputVersion,
        reuseActiveForTurn: true,
      });
    } catch (err) {
      // Gagal enqueue = infrastruktur: jangan diulang model.
      const rawCode = (err as { code?: unknown } | null)?.code;
      const code =
        typeof rawCode === "string"
          ? rawCode
          : "WORKSPACE_CHECK_ENQUEUE_FAILED";
      logger.error({ err }, "workspace check enqueue failed");
      emitStep(ctx, {
        command: cmd,
        output: `${code}: check tidak dapat dijalankan.`,
      });
      return {
        ...errorResult(
          "WORKSPACE_CHECK_INFRA",
          "Runner workspace tidak tersedia; check tidak dijalankan.",
          { errorCode: code },
        ),
        workspaceStop: { reason: "infra", summary: infraSummary(code) },
      };
    }

    // Phase 5 — the check step now exists as a running tool step (set by
    // the agent loop before dispatch). Advertise the queued job on it,
    // with the canonical command and job id so the FE can poll.
    const canonicalCommand =
      args.profile === "test" ? "bun test" : "tsc --noEmit";
    emitStep(ctx, {
      subject: args.profile,
      command: canonicalCommand,
      jobId: job.id,
      jobStatus: "queued",
    });

    const jobObjectId = new Types.ObjectId(job.id);
    const deadline = Date.now() + timeoutMs;
    let lastAdvertisedStatus: string | null = "queued";

    while (true) {
      if (ctx.abortSignal.aborted) {
        return errorResult(
          "WORKSPACE_CHECK_ABORTED",
          "Turn dibatalkan sebelum job selesai.",
          {
            status: "pending",
            jobId: job.id,
            profile: args.profile,
            hint: "Job mungkin sudah dibatalkan oleh stopTurn. Cek status aktual via GET /api/jobs/workspace/:id/output.",
          },
        );
      }
      if (Date.now() >= deadline) {
        // Phase 5 — preserve the pending hint on the step itself so the
        // FE can render "Tertunda" and later reconcile. The step closes
        // as `done` (via the agentLoop pending override) so this is not
        // a false terminal.
        emitStep(ctx, { jobId: job.id, jobStatus: "pending" });
        return pendingResult(job.id, args.profile);
      }

      await new Promise((resolve) => setTimeout(resolve, CHECK_POLL_MS));

      let fresh;
      try {
        fresh = await getWorkspaceJobForUser(jobObjectId, ctx.userId);
      } catch (err) {
        return errorResult(
          "WORKSPACE_CHECK_POLL_FAILED",
          err instanceof Error ? err.message : String(err),
          { jobId: job.id },
        );
      }

      // Phase 5 — reflect the running state as soon as the worker picks
      // up the job. Do not advertise `running` before that.
      if (fresh.status !== lastAdvertisedStatus) {
        if (fresh.status === "running" || fresh.status === "cancelling") {
          emitStep(ctx, { jobStatus: "running" });
        } else if (
          fresh.status === "succeeded" ||
          fresh.status === "failed" ||
          fresh.status === "cancelled" ||
          fresh.status === "expired"
        ) {
          emitStep(ctx, { jobStatus: fresh.status });
        }
        lastAdvertisedStatus = fresh.status;
      }

      const terminal =
        fresh.status === "succeeded" ||
        fresh.status === "failed" ||
        fresh.status === "cancelled" ||
        fresh.status === "expired";

      if (!terminal) continue;

      const ht = headTail(fresh.stdout ?? "", fresh.stderr ?? "");
      // Phase 5 — push bounded, sanitized log + real exit code before the
      // tool returns so the step carries the actual result on persist.
      const safeOutput = sanitizeActivityOutput(
        [fresh.stdout ?? "", fresh.stderr ?? ""].filter(Boolean).join("\n") ||
          (fresh.error?.message ?? ""),
        2048,
      );
      emitStep(ctx, {
        jobId: job.id,
        jobStatus: fresh.status,
        exitCode: fresh.exitCode ?? null,
        ...(safeOutput ? { output: safeOutput } : {}),
      });
      const durationMs =
        fresh.startedAt && fresh.finishedAt
          ? fresh.finishedAt.getTime() - fresh.startedAt.getTime()
          : 0;
      const base = {
        profile: args.profile,
        jobId: job.id,
        status: fresh.status,
        exitCode: fresh.exitCode ?? null,
        durationMs,
        logHead: ht.head,
        logTail: ht.tail,
        truncated: ht.truncated,
      };

      if (fresh.status === "succeeded" && fresh.ok) {
        return okResult(base);
      }

      // Status selain succeeded = failed/cancelled/expired.
      // Cancelled/expired tidak memakan budget perbaikan.
      if (fresh.status === "failed") {
        const errCode = fresh.error?.code ?? null;
        if (errCode && errCode !== "WORKSPACE_RUN_FAILED") {
          // Error infrastruktur (runner/workdir/izin), bukan assertion gagal:
          // tidak memakan siklus perbaikan dan tidak diulang.
          return {
            ...errorResult(
              "WORKSPACE_CHECK_INFRA",
              "Runner/infrastruktur workspace tidak tersedia; ini bukan kegagalan test.",
              { ...base, errorCode: errCode },
            ),
            workspaceStop: {
              reason: "infra",
              summary: infraSummary(errCode),
            },
          };
        }
        const failures = countRealFailures(turnJobs) + 1;
        const remaining = repairsRemaining(failures);
        const failedRes = errorResult(
          "WORKSPACE_CHECK_FAILED",
          `Check ${args.profile} gagal.`,
          {
            ...base,
            failedChecks: failures,
            remaining,
            hint:
              remaining > 0
                ? "Ubah source lewat write/patch yang berhasil, lalu panggil workspace_check lagi."
                : "Batas perbaikan tercapai. Laporkan status ke user.",
          },
        );
        return remaining === 0
          ? {
              ...failedRes,
              workspaceStop: {
                reason: "limit",
                summary: limitSummary(args.profile, fresh.exitCode ?? null),
              },
            }
          : failedRes;
      }

      return errorResult(
        "WORKSPACE_CHECK_TERMINAL",
        `Check ${args.profile} berakhir ${fresh.status}.`,
        base,
      );
    }
  },
});

// ── Helpers untuk import ─────────────────────────────────────────────────

function isProbablyTextMime(mime: string): boolean {
  return (
    mime === "application/json" ||
    mime === "application/javascript" ||
    mime === "application/typescript" ||
    mime === "application/x-typescript" ||
    mime === "application/xml" ||
    mime === "application/yaml" ||
    mime === "application/x-yaml" ||
    mime === "application/toml"
  );
}

function safeBasename(name: string): string {
  const base = name.replace(/\\/g, "/").split("/").pop() ?? "";
  const cleaned = base
    .replace(/[\0\r\n]/g, "")
    .replace(/^\.+/, "")
    .replace(/[^\w.\-()+ ]+/g, "_")
    .trim();
  if (!cleaned) return "file.txt";
  return cleaned.slice(0, 200);
}

let readFileBytesHook: ((fileId: Types.ObjectId) => Promise<Buffer>) | null =
  null;

/**
 * Registrasi helper pembaca byte file. Panggil sekali dari startup
 * (server.ts / worker.ts) dengan fungsi dari layer storage Anda:
 *
 *   import { readFileBuffer } from "./src/services/files/storage.js";
 *   registerWorkspaceImportReader((id) => readFileBuffer(id));
 *
 * Tanpa registrasi, `workspace_import` mengembalikan
 * `WORKSPACE_IMPORT_UNAVAILABLE` (tidak crash).
 */
export function registerWorkspaceImportReader(
  fn: (fileId: Types.ObjectId) => Promise<Buffer>,
): void {
  readFileBytesHook = fn;
}

async function readFileDocBytes(fileId: Types.ObjectId): Promise<Buffer> {
  if (!readFileBytesHook) {
    throw new Error(
      "storage reader belum diregistrasi (registerWorkspaceImportReader)",
    );
  }
  return readFileBytesHook(fileId);
}
