// backend/src/services/orchestrator/runWithFallback.ts
//
// Phase 7 — coba primary, lalu daftar fallback dengan deadline total.
// Fallback hanya dipicu bila:
//   1. `isEligible(err)` true (429 / 5xx / network).
//   2. `hasEmittedOutput()` false — mencegah duplikasi token / file /
//      debit setelah sebagian jawaban sudah dilihat user atau tool
//      sudah dieksekusi.
//   3. Deadline total belum lewat.
//   4. Belum attempt terakhir.
//
// `signal` aborted dihormati di setiap tahap; percobaan berikut
// dihentikan tanpa fallback. Error terakhir dilempar bila semua gagal.

import { env } from "../../config/env.js";

// AbortSignal adalah global Node ≥15. Re-export agar caller tidak perlu
// import dari mana pun.
export type Signal = AbortSignal;

export interface FallbackAttempt {
  model: string;
  reason: "primary" | "fallback";
  error?: { name: string; code?: string };
}

export interface FallbackOptions<T> {
  primary: string;
  fallbacks: string[];
  isEligible: (err: unknown) => boolean;
  hasEmittedOutput: () => boolean;
  execute: (model: string) => Promise<T>;
  signal: Signal;
  deadlineMs: number;
  onFallback?: (from: string, to: string, err: unknown) => void;
}

export interface FallbackResult<T> {
  value: T;
  attempts: FallbackAttempt[];
  finalModel: string;
  usedFallback: boolean;
}

export class FallbackDeadlineError extends Error {
  readonly attempts: FallbackAttempt[];
  readonly lastError: unknown;
  constructor(attempts: FallbackAttempt[], lastError: unknown) {
    super(`Fallback deadline exceeded after ${attempts.length} attempt(s)`);
    this.name = "FallbackDeadlineError";
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

export async function runWithFallback<T>(
  opts: FallbackOptions<T>,
): Promise<FallbackResult<T>> {
  const chain = [opts.primary, ...opts.fallbacks];
  const attempts: FallbackAttempt[] = [];
  const startedAt = Date.now();
  let lastErr: unknown;

  for (let i = 0; i < chain.length; i++) {
    const model = chain[i]!;

    if (opts.signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (i > 0 && Date.now() - startedAt > opts.deadlineMs) {
      throw new FallbackDeadlineError(attempts, lastErr);
    }

    const record: FallbackAttempt = {
      model,
      reason: i === 0 ? "primary" : "fallback",
    };
    attempts.push(record);

    try {
      const value = await opts.execute(model);
      return {
        value,
        attempts,
        finalModel: model,
        usedFallback: i > 0,
      };
    } catch (err) {
      lastErr = err;
      record.error = {
        name: err instanceof Error ? err.name : "unknown",
        ...(typeof (err as { status?: unknown }).status === "number"
          ? { code: String((err as { status: number }).status) }
          : {}),
      };

      if (opts.signal.aborted) throw err;
      if (opts.hasEmittedOutput()) throw err;
      if (!opts.isEligible(err)) throw err;
      if (i === chain.length - 1) throw err;
      if (Date.now() - startedAt > opts.deadlineMs) {
        throw new FallbackDeadlineError(attempts, err);
      }
      opts.onFallback?.(model, chain[i + 1]!, err);
    }
  }

  throw lastErr;
}

function parseModelList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Apakah model boleh dipakai untuk capability tertentu? Kosong di env
 * berarti "tidak dibatasi".
 */
export function isCapabilityCompatible(
  model: string,
  input: { hasTools: boolean; hasVision: boolean },
): boolean {
  if (input.hasTools) {
    const supported = parseModelList(env.LLM_TOOL_MODELS);
    if (supported.length > 0 && !supported.includes(model)) return false;
  }
  if (input.hasVision) {
    const supported = parseModelList(env.LLM_VISION_MODELS);
    if (supported.length > 0 && !supported.includes(model)) return false;
  }
  return true;
}

/**
 * Resolve fallback chain dari env. Filter: bukan primary, capability-
 * compatible, dan tidak melebihi `FALLBACK_MAX_ATTEMPTS - 1`.
 */
export function resolveFallbackModels(
  primary: string,
  input: { hasTools: boolean; hasVision: boolean },
): string[] {
  const raw = env.FALLBACK_MODELS;
  if (!raw) return [];
  return parseModelList(raw)
    .filter((m) => m !== primary)
    .filter((m) => isCapabilityCompatible(m, input))
    .slice(0, Math.max(0, env.FALLBACK_MAX_ATTEMPTS - 1));
}
