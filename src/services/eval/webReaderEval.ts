// src/services/eval/webReaderEval.ts
//
// Phase 11A — tipe + helper murni untuk eval offline web reader. Test
// dan smoke mengimpor modul ini agar laporan punya bentuk yang stabil
// dan berversi. Tidak ada I/O di sini.
import type { WebReadResult, WebReadStatus } from "../tools/webReader.js";

export const RUNNER_VERSION = "1";

export type EvalProvider = "builtin" | "crawl4ai" | "firecrawl";

export interface ProviderMetrics {
  provider: EvalProvider;
  status: WebReadStatus;
  elapsedMs: number;
  httpCalls: number;
  finalUrl: string | null;
  finalPath: string | null;
  finalPathMatches: boolean;
  title: string;
  titleMatches: boolean | null;
  totalChars: number;
  limited: boolean;
  mustContainHits: number;
  mustContainTotal: number;
  mustNotContainHits: number;
  mustNotContainTotal: number;
  tableCellsPresent: number;
  tableCellsTotal: number;
  /** null = tidak tersedia (fixture offline / tanpa tabel harga). */
  costUsd: null;
  costNote: string;
  /** null = RAM eksternal (self-host/SaaS) tidak terlihat dari proses ini. */
  rssDeltaMb: number | null;
  errorCode?: string;
}

export interface Deltas {
  mustContainDelta: number;
  mustNotContainDelta: number;
  tableCellsDelta: number;
  elapsedMsDelta: number;
  finalPathMatches: boolean;
  status: WebReadStatus;
}

export interface CaseReport {
  caseId: string;
  description: string;
  expected: {
    title: string | null;
    mustContain: string[];
    mustNotContain: string[];
    tableCells: string[];
    finalPath: string;
  };
  providers: ProviderMetrics[];
  baseline: "builtin";
  deltas: Partial<Record<EvalProvider, Deltas>>;
}

export interface EvalReport {
  fixtureVersion: string;
  runnerVersion: string;
  generatedAt: string;
  cases: CaseReport[];
}

export function countContains(
  text: string,
  needles: readonly string[],
): number {
  let n = 0;
  for (const needle of needles) {
    if (needle.length > 0 && text.includes(needle)) n += 1;
  }
  return n;
}

export function pathOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

export function deltaVs(
  baseline: ProviderMetrics,
  other: ProviderMetrics,
): Deltas {
  return {
    mustContainDelta: other.mustContainHits - baseline.mustContainHits,
    mustNotContainDelta: other.mustNotContainHits - baseline.mustNotContainHits,
    tableCellsDelta: other.tableCellsPresent - baseline.tableCellsPresent,
    elapsedMsDelta: other.elapsedMs - baseline.elapsedMs,
    finalPathMatches: other.finalPathMatches,
    status: other.status,
  };
}

export function costNoteFor(provider: EvalProvider): string {
  switch (provider) {
    case "builtin":
      return "self-host HTTP; no billable call";
    case "crawl4ai":
      return "self-host; RAM external; pricing unknown";
    case "firecrawl":
      return "SaaS; pricing not configured in offline eval";
  }
}

export function metricsFromResult(input: {
  provider: EvalProvider;
  result: WebReadResult;
  elapsedMs: number;
  httpCalls: number;
  rssDeltaMb: number | null;
  expected: {
    title: string | null;
    mustContain: string[];
    mustNotContain: string[];
    tableCells: string[];
    finalPath: string;
  };
  /** Semua URL final hasil (untuk kasus redirect multipel). */
  finalUrls: string[];
}): ProviderMetrics {
  const {
    provider,
    result,
    elapsedMs,
    httpCalls,
    rssDeltaMb,
    expected,
    finalUrls,
  } = input;
  const mustContainHits = countContains(result.text, expected.mustContain);
  const mustNotContainHits = countContains(
    result.text,
    expected.mustNotContain,
  );
  const tableCellsPresent = countContains(result.text, expected.tableCells);
  const finalPath = pathOf(result.finalUrl);
  const finalPathMatches =
    finalUrls.length === 0
      ? false
      : finalUrls.every((u) => pathOf(u) === expected.finalPath);
  const titleMatches =
    expected.title === null ? null : result.title === expected.title;
  return {
    provider,
    status: result.status,
    elapsedMs,
    httpCalls,
    finalUrl: result.finalUrl,
    finalPath,
    finalPathMatches,
    title: result.title,
    titleMatches,
    totalChars: result.totalChars,
    limited: result.limited,
    mustContainHits,
    mustContainTotal: expected.mustContain.length,
    mustNotContainHits,
    mustNotContainTotal: expected.mustNotContain.length,
    tableCellsPresent,
    tableCellsTotal: expected.tableCells.length,
    costUsd: null,
    costNote: costNoteFor(provider),
    rssDeltaMb,
  };
}
