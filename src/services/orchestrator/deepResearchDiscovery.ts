import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { readWebPage } from "../tools/webReader.js";
import type { RetrievedChunk } from "../rag/types.js";
import {
  dedupeCandidates,
  type SearchCandidate,
  type SearchProvider,
} from "./searchProvider.js";
import { scoreAndSort } from "./candidateRank.js";
import type { DeepResearchSource } from "./deepResearch.js";

export interface DiscoveryBudget {
  maxQueries: number;
  maxPages: number;
  parallelReads: number;
  deadlineMs: number;
  perPageTimeoutMs: number;
}

export interface DiscoveryInput {
  query?: string;
  explicitUrls?: string[];
  provider: SearchProvider | null;
  budget?: Partial<DiscoveryBudget>;
  signal: AbortSignal;
  /** Test-only: allow private-IP targets. Ignored in production. */
  allowPrivatePages?: boolean;
  /** Caller's user id, forwarded to webReader for per-user/domain limits. */
  userId?: string;
}

export interface DiscoveredSource extends DeepResearchSource {
  candidate: SearchCandidate;
}

export interface EvidenceMeta {
  candidate: SearchCandidate;
  finalUrl: string;
  title: string;
  limited: boolean;
}

export interface DiscoveryResult {
  sources: DiscoveredSource[];
  evidence: Map<string, EvidenceMeta>;
  unavailable: boolean;
  aborted: boolean;
  candidates: SearchCandidate[];
  duplicates: number;
  budget: DiscoveryBudget;
}

function effectiveBudget(
  partial: Partial<DiscoveryBudget> = {},
): DiscoveryBudget {
  return {
    maxQueries: partial.maxQueries ?? env.DEEP_SEARCH_MAX_QUERIES,
    maxPages: partial.maxPages ?? env.DEEP_SEARCH_MAX_PAGES,
    parallelReads: partial.parallelReads ?? env.DEEP_SEARCH_PARALLEL_READS,
    deadlineMs: partial.deadlineMs ?? env.DEEP_SEARCH_DEADLINE_MS,
    perPageTimeoutMs:
      partial.perPageTimeoutMs ?? env.DEEP_SEARCH_PER_PAGE_TIMEOUT_MS,
  };
}

function buildEvidenceId(index: number): string {
  return `w${index + 1}`;
}

function safeHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** Extracts http(s) URLs from a free-form prompt. */
export function extractExplicitUrls(text: string): string[] {
  const urls = new Set<string>();
  const re = /https?:\/\/[^\s<>"'`]+/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const cleaned = m[0].replace(/[.,;:!?)\]}]+$/g, "");
    try {
      const u = new URL(cleaned);
      if (u.protocol === "http:" || u.protocol === "https:") {
        urls.add(cleaned);
      }
    } catch {
      /* skip invalid */
    }
  }
  return [...urls];
}

function buildDiscoveredSources(
  candidates: SearchCandidate[],
  turnSignal: AbortSignal,
  evidence: Map<string, EvidenceMeta>,
  allowPrivatePages: boolean,
  userId: string | undefined,
): DiscoveredSource[] {
  return candidates.map((candidate, idx) => {
    const id = buildEvidenceId(idx);
    return {
      id,
      label: candidate.title || safeHostname(candidate.url),
      candidate,
      fetch: async (signal: AbortSignal) => {
        const combined = AbortSignal.any([signal, turnSignal]);
        if (combined.aborted) throw new Error("ABORTED");
        // Phase 7 — fetch lewat webReader agar per-turn budget (dipakai
        // bersama web_scrape) dan batas per-user/domain berlaku. Search
        // provider tetap metadata-only: discovery tidak membuka koneksi
        // sendiri, semua I/O dipusatkan di sini.
        const result = await readWebPage({
          url: candidate.url,
          mode: "fast",
          signal: combined,
          ...(userId ? { userId } : {}),
          ...(allowPrivatePages ? { allowPrivate: true } : {}),
        });
        if (result.status !== "ok") {
          throw new Error(
            result.errorCode ?? result.status.toUpperCase(),
          );
        }
        const finalUrl = result.finalUrl ?? candidate.url;
        evidence.set(id, {
          candidate,
          finalUrl,
          title: result.title || safeHostname(finalUrl),
          limited: result.limited,
        });
        const chunk: RetrievedChunk = {
          chunkId: `${id}:0`,
          text: result.text,
        } as RetrievedChunk;
        return [chunk];
      },
    };
  });
}

/**
 * Discovers candidate URLs (via provider or explicit user URLs) and builds
 * `DeepResearchSource` closures suitable for `runDeepResearch`.
 *
 * - Explicit URLs bypass the provider (no network cost).
 * - Duplicate URLs (after tracking-param normalization) are collapsed.
 * - Page reads are capped by `budget.maxPages`; the caller's parallel
 *   limit is enforced downstream by `runParallelSources`.
 */
export async function discoverDeepResearchSources(
  input: DiscoveryInput,
): Promise<DiscoveryResult> {
  const budget = effectiveBudget(input.budget);
  const evidence = new Map<string, EvidenceMeta>();
  const explicit = input.explicitUrls ?? [];
  const allowPrivatePages =
    input.allowPrivatePages === true && env.NODE_ENV !== "production";

  if (input.signal.aborted) {
    return {
      sources: [],
      evidence,
      unavailable: false,
      aborted: true,
      candidates: [],
      duplicates: 0,
      budget,
    };
  }

  // Case 1: explicit URLs — no provider traffic.
  if (explicit.length > 0) {
    const candidates: SearchCandidate[] = [];
    for (const url of explicit.slice(0, budget.maxPages)) {
      try {
        const u = new URL(url);
        candidates.push({ title: u.hostname, url });
      } catch {
        /* skip invalid */
      }
    }
    const { kept, duplicates } = dedupeCandidates(candidates);
    return {
      sources: buildDiscoveredSources(
        kept,
        input.signal,
        evidence,
        allowPrivatePages,
        input.userId,
      ),
      evidence,
      unavailable: kept.length === 0,
      aborted: false,
      candidates: kept,
      duplicates,
      budget,
    };
  }

  // Case 2: no URL and no provider — surface unavailable.
  if (!input.provider || env.DEEP_SEARCH_PROVIDER === "none") {
    return {
      sources: [],
      evidence,
      unavailable: true,
      aborted: false,
      candidates: [],
      duplicates: 0,
      budget,
    };
  }

  const query = (input.query ?? "").trim();
  if (!query) {
    return {
      sources: [],
      evidence,
      unavailable: true,
      aborted: false,
      candidates: [],
      duplicates: 0,
      budget,
    };
  }

  // Case 3: query the provider. Phase 2 baseline uses one query per turn.
  let raw: SearchCandidate[] = [];
  try {
    raw = await input.provider.search(query, {
      maxResults: Math.min(20, Math.max(1, budget.maxPages * 2)),
      signal: input.signal,
    });
  } catch (err) {
    const aborted = input.signal.aborted;
    logger.warn(
      {
        provider: input.provider.name,
        aborted,
        errName: err instanceof Error ? err.name : "unknown",
        errMessage: err instanceof Error ? err.message.slice(0, 200) : "",
      },
      "deep-research provider search failed",
    );
    return {
      sources: [],
      evidence,
      unavailable: !aborted,
      aborted,
      candidates: [],
      duplicates: 0,
      budget,
    };
  }

  // Phase 12 — content-aware dedupe (judul sama di URL berbeda dianggap
  // duplikat konten) + relevance ranking (primary source, tahun, kata,
  // tipe pertanyaan). Setelah sorted, ID `w1..wN` mengikuti urutan skor.
  const { kept, duplicates } = dedupeCandidates(raw, { contentAware: true });
  const ranked = scoreAndSort(kept, query);
  const capped = ranked.slice(0, budget.maxPages);
  return {
    sources: buildDiscoveredSources(
      capped,
      input.signal,
      evidence,
      allowPrivatePages,
      input.userId,
    ),
    evidence,
    unavailable: capped.length === 0,
    aborted: false,
    candidates: capped,
    duplicates,
    budget,
  };
}
