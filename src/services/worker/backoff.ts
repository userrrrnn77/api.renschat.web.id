// src/services/worker/backoff.ts
import { env } from "../../config/env.js";

/**
 * Exponential backoff dengan jitter (full-jitter style: 0..max).
 * attempt=1 → base, attempt=2 → 2*base, dst sampai max.
 * Jitter = random(0, jitterRatio * delay) ditambahkan agar dua worker
 * tidak retry serentak (anti-herd).
 */
export function computeBackoffMs(attempt: number): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const exp = Math.min(
    env.WORKER_BACKOFF_MAX_MS,
    env.WORKER_BACKOFF_BASE_MS * 2 ** (safeAttempt - 1),
  );
  const jitter = Math.random() * exp * env.WORKER_BACKOFF_JITTER_RATIO;
  return Math.floor(exp + jitter);
}

export function nextAttemptAtFromNow(attempt: number): Date {
  return new Date(Date.now() + computeBackoffMs(attempt));
}
