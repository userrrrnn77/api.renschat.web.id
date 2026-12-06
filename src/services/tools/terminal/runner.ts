// src/services/tools/terminal/runner.ts

import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Types } from "mongoose";
import { FileDocModel } from "../../../models/FileDoc.js";
import { ToolRunModel } from "../../../models/ToolRun.js";
import { getStorage } from "../../../storage/index.js";
import { logger } from "../../../config/logger.js";
import {
  getCommand,
  listCommandNames,
  type TerminalCommandContext,
  type TerminalCommandResult,
} from "./registry.js";

const MAX_OUTPUT = 64 * 1024;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 20;
const FILE_ID_REGEX = /^[a-f0-9]{24}$/i;
const SAFE_NAME_REGEX = /[^a-zA-Z0-9._-]/g;
const MINIMAL_PATH = "/usr/local/bin:/usr/bin:/bin";

// ─── Rate limit (sliding window in-memory per user) ────────────────────────

const rateBuckets = new Map<string, number[]>();

function checkRateLimit(userId: string): boolean {
  const now = Date.now();
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const bucket = rateBuckets.get(userId) ?? [];
  while (bucket.length > 0 && bucket[0] < cutoff) bucket.shift();
  if (bucket.length >= RATE_LIMIT_MAX) {
    rateBuckets.set(userId, bucket);
    return false;
  }
  bucket.push(now);
  rateBuckets.set(userId, bucket);
  return true;
}

// ─── Public types ─────────────────────────────────────────────────────────

export interface RunCommandInput {
  command: string;
  args: Record<string, unknown>;
}

export interface RunCommandContext {
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  messageId: Types.ObjectId;
  /**
   * Phase 6F — turn abort signal. Diteruskan ke command context dan
   * dipakai untuk menghentikan command yang sedang berjalan saat user
   * membatalkan turn.
   */
  signal?: AbortSignal;
}

export interface RunCommandResult {
  ok: boolean;
  data?: unknown;
  /** Salah satu: RATE_LIMIT, COMMAND_NOT_ALLOWED, INVALID_ARGS, TIMEOUT, COMMAND_ERROR */
  error?: string;
  exitCode?: number;
}

// ─── Main entry ───────────────────────────────────────────────────────────

export async function runTerminalCommand(
  input: RunCommandInput,
  ctx: RunCommandContext,
): Promise<RunCommandResult> {
  const startedAt = Date.now();
  const userIdStr = ctx.userId.toString();

  if (!checkRateLimit(userIdStr)) {
    await recordRun(ctx, input, false, undefined, Date.now() - startedAt);
    return { ok: false, error: "RATE_LIMIT" };
  }

  const cmd = getCommand(input.command);
  if (!cmd) {
    await recordRun(ctx, input, false, undefined, Date.now() - startedAt);
    return { ok: false, error: "COMMAND_NOT_ALLOWED" };
  }

  // Validasi fileId (24 hex), tolak path separators & ".."
  const fileIdCheck = validateFileIdArgs(input.args);
  if (fileIdCheck !== null) {
    await recordRun(ctx, input, false, undefined, Date.now() - startedAt);
    return { ok: false, error: "INVALID_ARGS", data: fileIdCheck };
  }

  // Validasi args per command
  let parsedArgs: unknown;
  try {
    parsedArgs = cmd.argsSchema.parse(input.args);
  } catch (err) {
    await recordRun(ctx, input, false, undefined, Date.now() - startedAt);
    return {
      ok: false,
      error: "INVALID_ARGS",
      data: err instanceof Error ? err.message : String(err),
    };
  }

  const runId = crypto.randomUUID();
  const baseDir = join(tmpdir(), "genui", ctx.sessionId.toString());
  const workdir = join(baseDir, runId);
  await mkdir(workdir, { recursive: true });

  try {
    const termCtx: TerminalCommandContext = {
      userId: ctx.userId,
      sessionId: ctx.sessionId,
      messageId: ctx.messageId,
      runId,
      workdir,
      materializeFile: (fileId) => materializeFile(fileId, ctx, workdir),
      readFileText: (fileId) => readFileText(fileId, ctx),
      readFileBytes: (fileId) => readFileBytes(fileId, ctx),
      ...(ctx.signal !== undefined ? { abortSignal: ctx.signal } : {}),
    };

    // Phase 6F — drive the command with a single settle-once promise
    // that races cmd.run() against timeout and abort. Using a shared
    // `finish` also clears the timer and the abort listener exactly
    // once, so the promise returned by cmd.run() being discarded by
    // the timeout/abort path is not a leak (the command's own
    // subprocess timeout will clean up its child).
    let timedOut = false;
    let aborted = false;

    const result = await new Promise<TerminalCommandResult>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      function onAbort(): void {
        aborted = true;
        finish({ ok: false, error: "ABORTED" });
      }

      function finish(r: TerminalCommandResult): void {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
        resolve(r);
      }

      timer = setTimeout(() => {
        timedOut = true;
        finish({ ok: false, error: "TIMEOUT" });
      }, cmd.timeoutMs);
      timer.unref?.();

      if (ctx.signal) {
        if (ctx.signal.aborted) {
          onAbort();
          return;
        }
        ctx.signal.addEventListener("abort", onAbort, { once: true });
      }

      void cmd.run(parsedArgs, termCtx).then(
        (r) => finish(r),
        (err) =>
          finish({
            ok: false,
            error: "COMMAND_ERROR",
            data: err instanceof Error ? err.message : String(err),
          }),
      );
    });
    const durationMs = Date.now() - startedAt;

    await recordRun(ctx, input, result.ok, result.exitCode, durationMs);

    if (timedOut) return { ok: false, error: "TIMEOUT" };
    if (aborted) return { ok: false, error: "ABORTED" };
    if (!result.ok) {
      return {
        ok: false,
        error: result.error ?? "COMMAND_ERROR",
        ...(result.data !== undefined ? { data: result.data } : {}),
        ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      };
    }
    return {
      ok: true,
      ...(result.data !== undefined ? { data: result.data } : {}),
      ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const message = err instanceof Error ? err.message : String(err);
    logger.warn(
      { err, command: input.command, sessionId: ctx.sessionId.toString() },
      "terminal command threw",
    );
    await recordRun(ctx, input, false, undefined, durationMs);
    return { ok: false, error: "COMMAND_ERROR", data: message };
  } finally {
    await rm(workdir, { recursive: true, force: true }).catch(() => {});
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────

function validateFileIdArgs(args: Record<string, unknown>): string | null {
  for (const [key, value] of Object.entries(args)) {
    if (key !== "fileId" || typeof value !== "string") continue;
    if (value.includes("..") || value.includes("/") || value.includes("\\")) {
      return "fileId tidak boleh mengandung path separators atau '..'";
    }
    if (!FILE_ID_REGEX.test(value)) {
      return "fileId harus 24 karakter hex";
    }
  }
  return null;
}

async function recordRun(
  ctx: RunCommandContext,
  input: RunCommandInput,
  ok: boolean,
  exitCode: number | undefined,
  durationMs: number,
): Promise<void> {
  try {
    const argsHash = new Bun.CryptoHasher("sha256")
      .update(JSON.stringify(input.args))
      .digest("hex");
    await ToolRunModel.create({
      sessionId: ctx.sessionId,
      messageId: ctx.messageId,
      tool: "run_command",
      command: input.command,
      argsHash,
      ok,
      ...(exitCode !== undefined ? { exitCode } : {}),
      durationMs,
    });
  } catch (err) {
    logger.warn({ err }, "recordRun failed");
  }
}

async function loadOwnedFile(
  fileId: string,
  ctx: RunCommandContext,
): Promise<{
  name: string;
  size: number;
  storageKey: string;
  status: string;
}> {
  if (!FILE_ID_REGEX.test(fileId)) {
    throw new Error("fileId tidak valid");
  }
  const doc = await FileDocModel.findOne({
    _id: fileId,
    userId: ctx.userId,
    sessionId: ctx.sessionId,
  }).lean();
  if (!doc) throw new Error("File tidak ditemukan di sesi ini");
  if (doc.status !== "ready") {
    throw new Error(`File status: ${doc.status}`);
  }
  return {
    name: doc.name,
    size: doc.size,
    storageKey: doc.storage.key,
    status: doc.status,
  };
}

async function materializeFile(
  fileId: string,
  ctx: RunCommandContext,
  workdir: string,
): Promise<string> {
  const meta = await loadOwnedFile(fileId, ctx);
  const storage = getStorage();
  const bytes = await storage.readBytes(meta.storageKey, meta.size);
  const safeName =
    meta.name.replace(SAFE_NAME_REGEX, "_").slice(0, 100) || "file";
  const target = join(workdir, safeName);
  await writeFile(target, Buffer.from(bytes));
  return safeName;
}

async function readFileText(
  fileId: string,
  ctx: RunCommandContext,
): Promise<string> {
  const meta = await loadOwnedFile(fileId, ctx);
  const storage = getStorage();
  const bytes = await storage.readBytes(meta.storageKey, meta.size);
  return Buffer.from(bytes).toString("utf-8");
}

async function readFileBytes(
  fileId: string,
  ctx: RunCommandContext,
): Promise<Buffer> {
  const meta = await loadOwnedFile(fileId, ctx);
  const storage = getStorage();
  const bytes = await storage.readBytes(meta.storageKey, meta.size);
  return Buffer.from(bytes);
}

// ─── Spawn helper (dipakai command yang butuh subprocess, mis. pdf_info) ──

export interface SpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /**
   * Phase 6F — set when the corresponding stream was clipped at
   * MAX_OUTPUT. Caller can surface this to the model so it doesn't
   * assume completeness.
   */
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  /** Phase 6F — process was killed (timeout or abort). */
  killed?: boolean;
  killReason?: "timeout" | "abort";
}

export interface SpawnOptions {
  cwd: string;
  timeoutMs: number;
  /**
   * Phase 6F — turn abort signal. When aborted, the process is killed
   * via SIGKILL and the promise resolves with `killed: true,
   * killReason: "abort"`. Optional for backward compatibility with
   * callers that do not yet wire the turn signal.
   */
  signal?: AbortSignal;
}

export async function spawnBounded(
  bin: string,
  args: string[],
  opts: SpawnOptions,
): Promise<SpawnResult> {
  const proc = Bun.spawn([bin, ...args], {
    cwd: opts.cwd,
    env: { PATH: MINIMAL_PATH },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  let killReason: "timeout" | "abort" | undefined;
  const kill = (reason: "timeout" | "abort"): void => {
    if (killReason) return;
    killReason = reason;
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  };

  const timer = setTimeout(() => kill("timeout"), opts.timeoutMs);
  timer.unref?.();

  const onAbort = (): void => kill("abort");
  if (opts.signal) {
    if (opts.signal.aborted) kill("abort");
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }

  // Phase 6F — read both streams CONCURRENTLY with waiting for exit.
  // Reading after `await proc.exited` deadlocks when the child writes
  // more than the OS pipe buffer (~64 KiB): the child blocks on write,
  // we block on exit, nobody moves. Bounded read caps memory at
  // MAX_OUTPUT per stream while still draining the pipe so the child
  // never sees SIGPIPE.
  const readBounded = async (
    stream: ReadableStream<Uint8Array>,
  ): Promise<{ text: string; truncated: boolean }> => {
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8");
    let text = "";
    let total = 0;
    let truncated = false;
    try {
      while (true) {
        // Derive the local type from the reader itself. Bun/Node typings
        // use ReadableStreamDefaultReadResult (value?: on done), while
        // the DOM lib uses ReadableStreamReadResult (value required
        // when !done). Both narrow identically after `if (chunk.done)
        // break`, so deriving avoids a nominal mismatch across libs.
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch {
          // Stream errors after SIGKILL are expected — treat as EOF.
          break;
        }
        if (chunk.done) break;
        const value = chunk.value;
        if (!value || value.byteLength === 0) continue;
        if (!truncated) {
          const remaining = MAX_OUTPUT - total;
          if (value.byteLength <= remaining) {
            text += decoder.decode(value, { stream: true });
            total += value.byteLength;
          } else {
            text += decoder.decode(value.subarray(0, remaining), {
              stream: true,
            });
            total += remaining;
            truncated = true;
          }
        }
        // Beyond MAX_OUTPUT, keep draining without appending.
      }
      text += decoder.decode();
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
    return { text, truncated };
  };

  const stdoutP = readBounded(proc.stdout);
  const stderrP = readBounded(proc.stderr);

  // Hard deadline: never block the caller forever even if SIGKILL does
  // not stop the child (uninterruptible sleep, nested process, etc.).
  const hardDeadlineMs = opts.timeoutMs + 5_000;
  const hardTimer = setTimeout(() => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, hardDeadlineMs);
  hardTimer.unref?.();

  try {
    const [exitCode, stdoutR, stderrR] = await Promise.all([
      proc.exited,
      stdoutP,
      stderrP,
    ]);
    return {
      stdout: stdoutR.text,
      stderr: stderrR.text,
      exitCode: killReason ? -1 : exitCode,
      ...(stdoutR.truncated ? { stdoutTruncated: true } : {}),
      ...(stderrR.truncated ? { stderrTruncated: true } : {}),
      ...(killReason ? { killed: true, killReason } : {}),
    };
  } finally {
    clearTimeout(timer);
    clearTimeout(hardTimer);
    if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
  }
}
