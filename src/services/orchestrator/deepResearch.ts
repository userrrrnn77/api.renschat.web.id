// src/services/orchestrator/deepResearch.ts
import { logger } from "../../config/logger.js";
import type { RetrievedChunk } from "../rag/types.js";

export interface DeepResearchSource {
  id: string;
  /** Stable label used in citations (file name, URL, tool name). */
  label: string;
  /** Idempotent, abort-aware fetch of one independent source. */
  fetch: (signal: AbortSignal) => Promise<RetrievedChunk[]>;
}

export type DeepResearchSourceStatus = "ok" | "failed" | "aborted";

export interface DeepResearchSourceResult {
  id: string;
  label: string;
  status: DeepResearchSourceStatus;
  passages: RetrievedChunk[];
  error?: string;
  elapsedMs: number;
}

export interface DeepResearchClaim {
  claim: string;
  /** Chunk ids the claim is meant to rest on. */
  citations: string[];
}

export interface DeepResearchVerification {
  claim: string;
  citations: string[];
  supported: boolean;
}

export interface DeepResearchEvidenceMeta {
  id: string;
  url: string;
  finalUrl: string;
  title: string;
  limited: boolean;
}

export interface DeepResearchReport {
  sources: DeepResearchSourceResult[];
  verifications: DeepResearchVerification[];
  partial: boolean;
  aborted: boolean;
  /** Set when discovery could not run (no provider / no URL, etc). */
  unavailable?: boolean;
  /** Human-readable reason for `unavailable` or `partial`. */
  reason?: string;
  /** Per-source metadata for downstream citation building (Phase 3+). */
  evidence?: DeepResearchEvidenceMeta[];
}

export interface DeepResearchOptions {
  onRead?: (id: string, state: "running" | "done" | "failed" | "skipped") => void;
  maxParallel?: number;
  perSourceTimeoutMs?: number;
}

const DEFAULT_MAX_PARALLEL = 2;
const DEFAULT_TIMEOUT_MS = 8000;

/**
 * Runs independent sources concurrently with a bounded degree of parallelism.
 * Failed sources are recorded but never abort siblings. When `signal` fires,
 * in-flight fetches are cancelled and the queue is drained (partial report).
 */
export async function runParallelSources(
  sources: DeepResearchSource[],
  signal: AbortSignal,
  opts: DeepResearchOptions = {},
): Promise<DeepResearchSourceResult[]> {
  const maxParallel = Math.max(1, opts.maxParallel ?? DEFAULT_MAX_PARALLEL);
  const timeoutMs = Math.max(1, opts.perSourceTimeoutMs ?? DEFAULT_TIMEOUT_MS);
  const results: DeepResearchSourceResult[] = new Array(sources.length);
  const queue: Array<{ source: DeepResearchSource; index: number }> =
    sources.map((source, index) => ({ source, index }));

  const worker = async (): Promise<void> => {
    while (queue.length > 0) {
      if (signal.aborted) return;
      const next = queue.shift();
      if (!next) return;
      const { source, index } = next;
      opts.onRead?.(source.id, "running");
      const started = Date.now();
      const budget = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
      try {
        const passages = await source.fetch(budget);
        if (signal.aborted) {
          results[index] = {
            id: source.id,
            label: source.label,
            status: "aborted",
            passages: [],
            elapsedMs: Date.now() - started,
          };
          return;
        }
        results[index] = {
          id: source.id,
          label: source.label,
          status: "ok",
          passages,
          elapsedMs: Date.now() - started,
        };
      } catch (err) {
        if (signal.aborted) {
          results[index] = {
            id: source.id,
            label: source.label,
            status: "aborted",
            passages: [],
            elapsedMs: Date.now() - started,
          };
          return;
        }
        logger.debug(
          { err, sourceId: source.id },
          "deep-research source failed; keeping successful sources",
        );
        results[index] = {
          id: source.id,
          label: source.label,
          status: "failed",
          passages: [],
          error: err instanceof Error ? err.message : "SOURCE_FAILED",
          elapsedMs: Date.now() - started,
        };
      } finally {
        const status = results[index]?.status;
        opts.onRead?.(source.id, status === "ok" ? "done" : status === "aborted" ? "skipped" : "failed");
      }
    }
  };

  const workers = Array.from(
    { length: Math.min(maxParallel, Math.max(1, sources.length)) },
    () => worker(),
  );
  await Promise.all(workers);

  if (signal.aborted) {
    for (let i = 0; i < results.length; i++) {
      if (!results[i]) {
        results[i] = {
          id: sources[i].id,
          label: sources[i].label,
          status: "aborted",
          passages: [],
          elapsedMs: 0,
        };
      }
    }
  }

  return results.filter((r): r is DeepResearchSourceResult => Boolean(r));
}

function tokenOverlap(haystack: string, needle: string): number {
  const h = haystack.toLowerCase();
  const tokens = needle
    .toLowerCase()
    .split(/\W+/)
    .filter((t) => t.length >= 4);
  if (tokens.length === 0) return 0;
  return tokens.filter((t) => h.includes(t)).length;
}

/**
 * Verifies claims against the evidence collected from successful sources.
 * A claim without a matching citation is marked unsupported but kept, so the
 * synthesis step can surface the gap rather than silently drop it.
 */
export async function verifyClaims(
  claims: DeepResearchClaim[],
  passages: RetrievedChunk[],
  signal: AbortSignal,
): Promise<DeepResearchVerification[]> {
  signal.throwIfAborted();
  const byId = new Map(passages.map((p) => [p.chunkId, p]));
  return claims.map((c) => {
    const cited: RetrievedChunk[] = [];
    for (const id of c.citations) {
      const hit = byId.get(id);
      if (hit) cited.push(hit);
    }
    const tokens = c.claim
      .toLowerCase()
      .split(/\W+/)
      .filter((t) => t.length >= 4);
    const required = Math.max(1, Math.ceil(tokens.length / 2));
    const supported = cited.some(
      (p) => tokenOverlap(p.text, c.claim) >= required,
    );
    return {
      claim: c.claim,
      citations: cited.map((p) => p.chunkId),
      supported,
    };
  });
}

export function renderClaimCitations(
  verifications: DeepResearchVerification[],
): string {
  return verifications
    .map((v) => {
      const mark = v.supported ? "✓" : "?";
      const refs = v.citations.length ? ` [${v.citations.join(", ")}]` : "";
      return `- ${mark} ${v.claim}${refs}`;
    })
    .join("\n");
}

/**
 * Orchestrates the full deep-research pass:
 *   1. independent sources read in parallel (bounded),
 *   2. dependent verification waits for all reads,
 *   3. abort at any step yields a partial report, never throws.
 * Off unless the caller explicitly opts in.
 */
export async function runDeepResearch(
  input: { sources: DeepResearchSource[]; claims?: DeepResearchClaim[] },
  signal: AbortSignal,
  opts: DeepResearchOptions = {},
): Promise<DeepResearchReport> {
  if (signal.aborted) {
    return { sources: [], verifications: [], partial: true, aborted: true };
  }

  const sources = await runParallelSources(input.sources, signal, opts);
  const okPassages = sources
    .filter((s) => s.status === "ok")
    .flatMap((s) => s.passages);

  let verifications: DeepResearchVerification[] = [];
  if (!signal.aborted && input.claims && input.claims.length > 0) {
    try {
      verifications = await verifyClaims(input.claims, okPassages, signal);
    } catch {
      verifications = [];
    }
  }

  return {
    sources,
    verifications,
    partial: sources.some((s) => s.status === "failed"),
    aborted: signal.aborted,
  };
}
