// src/services/research/skyvernConfig.ts
import type { Env } from "../../config/env.js";

export type SkyvernUnavailableReason =
  | "DISABLED"
  | "MISSING_API_KEY"
  | "MISSING_WORKFLOW_ID"
  | "OK";

export interface SkyvernAvailability {
  available: boolean;
  reason: SkyvernUnavailableReason;
  workflowId: string | null;
  baseUrl: string;
}

export function checkSkyvernAvailability(
  envLike: Pick<
    Env,
    | "SKYVERN_ENABLED"
    | "SKYVERN_API_KEY"
    | "SKYVERN_WORKFLOW_ID"
    | "SKYVERN_BASE_URL"
  >,
): SkyvernAvailability {
  const workflowId = envLike.SKYVERN_WORKFLOW_ID ?? null;
  if (!envLike.SKYVERN_ENABLED) {
    return {
      available: false,
      reason: "DISABLED",
      workflowId,
      baseUrl: envLike.SKYVERN_BASE_URL,
    };
  }
  if (!envLike.SKYVERN_API_KEY) {
    return {
      available: false,
      reason: "MISSING_API_KEY",
      workflowId,
      baseUrl: envLike.SKYVERN_BASE_URL,
    };
  }
  if (!workflowId) {
    return {
      available: false,
      reason: "MISSING_WORKFLOW_ID",
      workflowId,
      baseUrl: envLike.SKYVERN_BASE_URL,
    };
  }
  return {
    available: true,
    reason: "OK",
    workflowId,
    baseUrl: envLike.SKYVERN_BASE_URL,
  };
}

/**
 * Memvalidasi bentuk periode. Yang diterima: `YYYY-MM`, `YYYY-Qn`, atau
 * `YYYY` (untuk laporan tahunan). Tujuan: mencegah parameter bebas masuk
 * ke workflow tanpa batas.
 */
export function isValidPeriod(period: string): boolean {
  return (
    /^\d{4}-(?:0[1-9]|1[0-2])$/.test(period) ||
    /^\d{4}-Q[1-4]$/.test(period) ||
    /^\d{4}$/.test(period)
  );
}
