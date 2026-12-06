// src/services/orchestrator/deepDive.ts
//
// Phase 13A — DeepDive: pisahkan dari quick search, pecah pertanyaan
// kompleks jadi sub-pertanyaan, jalankan pencarian susulan hanya bila
// ada kekosongan, dan batasi semua upaya dengan satu budget turn.
//
// Deterministik: tidak memanggil LLM untuk dekomposisi/verifikasi
// sub-pertanyaan. Reuse `discoverDeepResearchSources` + `runDeepResearch`
// per putaran. IDs di-reindex lintas putaran (`w1..wN`) agar stabil untuk
// sitasi & `buildPublicWebSources`.
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import type { RetrievedChunk } from "../rag/types.js";
import type { SearchProvider } from "./searchProvider.js";
import { analyzeClaim } from "./claimMatch.js";
import {
  discoverDeepResearchSources,
  type DiscoveredSource,
  type DiscoveryBudget,
} from "./deepResearchDiscovery.js";
import {
  runDeepResearch,
  type DeepResearchEvidenceMeta,
  type DeepResearchReport,
  type DeepResearchSourceResult,
} from "./deepResearch.js";

export interface SubQuestion {
  id: string;
  text: string;
}

export interface SubQuestionEvidence {
  subQuestionId: string;
  text: string;
  supportedBy: string[];
  status: "supported" | "partial" | "missing";
}

export interface DeepDiveRound {
  round: number;
  query: string;
  candidates: number;
  read: number;
  failed: number;
  aborted: boolean;
  elapsedMs: number;
}

export interface DeepDiveBudget {
  maxRounds: number;
  maxPages: number;
  deadlineMs: number;
  roundsUsed: number;
  pagesUsed: number;
  elapsedMs: number;
  exhausted: boolean;
}

export interface DiscoveredSourceMeta {
  id: string;
  url: string;
  title?: string;
  provider?: string;
}

export interface DeepDiveReport extends DeepResearchReport {
  rounds: DeepDiveRound[];
  subQuestions: SubQuestionEvidence[];
  budget: DeepDiveBudget;
  discoveredForSources: DiscoveredSourceMeta[];
}

export interface DeepDiveProgressSource {
  id: string;
  label: string;
  title: string;
  url: string;
}

export interface DeepDiveInput {
  query: string;
  explicitUrls?: string[];
  provider: SearchProvider | null;
  signal: AbortSignal;
  userId?: string;
  allowPrivatePages?: boolean;
  budget?: Partial<DeepDiveBudget>;
  onProgress?: {
    onSubQuestions?: (subQuestions: SubQuestion[]) => void;
    onRoundStart?: (round: number, query: string) => void;
    onDiscoveredSources?: (
      round: number,
      sources: DeepDiveProgressSource[],
    ) => void;
    onRead?: (
      id: string,
      state: "running" | "done" | "failed" | "skipped",
    ) => void;
    onRoundEnd?: (round: DeepDiveRound) => void;
  };
}

const MAX_SUB_QUESTIONS = 4;
const MIN_SUB_QUESTION_LENGTH = 4;

function effectiveBudget(
  partial: Partial<DeepDiveBudget> = {},
): DeepDiveBudget {
  const maxRounds = Math.max(1, partial.maxRounds ?? env.DEEP_DIVE_MAX_ROUNDS);
  const maxPages = Math.max(
    1,
    partial.maxPages ?? env.DEEP_DIVE_MAX_TOTAL_PAGES,
  );
  const deadlineMs = Math.max(
    1000,
    partial.deadlineMs ?? env.DEEP_SEARCH_DEADLINE_MS,
  );
  return {
    maxRounds,
    maxPages,
    deadlineMs,
    roundsUsed: 0,
    pagesUsed: 0,
    elapsedMs: 0,
    exhausted: false,
  };
}

/**
 * Deterministik: split pada tanda tanya/titik dua/`dan`/`serta`/`and`/`also`.
 * Tidak ada LLM. Jika tidak ada pemisah jelas, hasilkan satu sub-pertanyaan
 * (query asli), sehingga perilaku tetap sama dengan quick search pada
 * pertanyaan tunggal.
 */
export function decomposeQuestion(text: string): SubQuestion[] {
  const cleaned = text.trim();
  if (!cleaned) return [{ id: "q1", text: "" }];
  const parts = cleaned
    .split(/[?!;]+|(?:\s+(?:dan|serta|kemudian|juga|and|also)\s+)/i)
    .map((p) => p.trim())
    .filter((p) => p.length >= MIN_SUB_QUESTION_LENGTH);
  if (parts.length <= 1) return [{ id: "q1", text: cleaned }];
  return parts
    .slice(0, MAX_SUB_QUESTIONS)
    .map((p, i) => ({ id: `q${i + 1}`, text: p }));
}

function coverage(
  sq: SubQuestion,
  passages: RetrievedChunk[],
  sourceIds: string[],
): { ratio: number; sources: string[] } {
  const analysis = analyzeClaim(sq.text);
  const words = analysis.words;
  if (words.length === 0) return { ratio: 0, sources: [] };
  let bestRatio = 0;
  const matched = new Set<string>();
  for (const p of passages) {
    const pLower = p.text.toLowerCase();
    const hits = words.filter((w) => pLower.includes(w)).length;
    const ratio = hits / words.length;
    if (ratio > bestRatio) bestRatio = ratio;
    if (ratio >= 0.5) {
      const srcId = p.chunkId.split(":")[0];
      if (sourceIds.includes(srcId)) matched.add(srcId);
    }
  }
  return { ratio: bestRatio, sources: [...matched] };
}

function reindexRound(
  discoverySources: DiscoveredSource[],
  report: DeepResearchReport,
  evidenceById: Map<
    string,
    {
      finalUrl: string;
      title: string;
      limited: boolean;
      candidate: { url: string };
    }
  >,
  startWId: number,
  provider: string | undefined,
): {
  sources: DeepResearchSourceResult[];
  evidence: DeepResearchEvidenceMeta[];
  discovered: DiscoveredSourceMeta[];
} {
  const idMap = new Map<string, string>();
  discoverySources.forEach((s, i) => {
    idMap.set(s.id, `w${startWId + i}`);
  });
  const sources = report.sources.map((s) => {
    const newId = idMap.get(s.id) ?? s.id;
    return {
      ...s,
      id: newId,
      passages: s.passages.map((p) => ({
        ...p,
        chunkId: `${newId}:0`,
      })),
    };
  });
  const evidence: DeepResearchEvidenceMeta[] = [];
  for (const src of report.sources) {
    const meta = evidenceById.get(src.id);
    if (src.status === "ok" && meta) {
      const newId = idMap.get(src.id) ?? src.id;
      evidence.push({
        id: newId,
        url: meta.candidate.url,
        finalUrl: meta.finalUrl,
        title: meta.title,
        limited: meta.limited,
      });
    }
  }
  const discovered: DiscoveredSourceMeta[] = discoverySources.map((s) => {
    const newId = idMap.get(s.id) ?? s.id;
    return {
      id: newId,
      url: s.candidate.url,
      ...(s.candidate.title ? { title: s.candidate.title } : {}),
      ...(provider ? { provider } : {}),
    };
  });
  return { sources, evidence, discovered };
}

export async function runDeepDive(
  input: DeepDiveInput,
): Promise<DeepDiveReport> {
  const budget = effectiveBudget(input.budget);
  const subQuestions = decomposeQuestion(input.query);
  input.onProgress?.onSubQuestions?.(subQuestions);

  const subQuestionEvidence: SubQuestionEvidence[] = subQuestions.map((q) => ({
    subQuestionId: q.id,
    text: q.text,
    supportedBy: [],
    status: "missing",
  }));

  const rounds: DeepDiveRound[] = [];
  const allSources: DeepResearchSourceResult[] = [];
  const allEvidence: DeepResearchEvidenceMeta[] = [];
  const discoveredForSources: DiscoveredSourceMeta[] = [];
  let nextWId = 1;
  let totalPages = 0;
  let aborted = false;
  let partial = false;
  let reason: string | undefined;
  const startedAt = Date.now();
  let previousSupport = "";

  let currentQuery = input.query;

  for (let round = 1; round <= budget.maxRounds; round++) {
    if (input.signal.aborted) {
      aborted = true;
      reason = "Dibatalkan";
      break;
    }
    if (Date.now() - startedAt >= budget.deadlineMs) {
      partial = true;
      reason = "Batas waktu";
      break;
    }
    if (totalPages >= budget.maxPages) {
      partial = true;
      reason = "Batas halaman";
      break;
    }

    input.onProgress?.onRoundStart?.(round, currentQuery);
    const rStart = Date.now();
    const remainingPages = budget.maxPages - totalPages;
    const remainingMs = budget.deadlineMs - (Date.now() - startedAt);

    const discoveryBudget: Partial<DiscoveryBudget> = {
      maxPages: remainingPages,
      deadlineMs: remainingMs,
    };

    const discovery = await discoverDeepResearchSources({
      query: currentQuery,
      ...(round === 1 && input.explicitUrls
        ? { explicitUrls: input.explicitUrls }
        : {}),
      provider: input.provider,
      signal: input.signal,
      ...(input.userId ? { userId: input.userId } : {}),
      ...(input.allowPrivatePages ? { allowPrivatePages: true } : {}),
      budget: discoveryBudget,
    });

    if (discovery.aborted) {
      aborted = true;
      reason = "Pencarian terhenti";
      rounds.push({
        round,
        query: currentQuery,
        candidates: 0,
        read: 0,
        failed: 0,
        aborted: true,
        elapsedMs: Date.now() - rStart,
      });
      break;
    }

    if (discovery.unavailable) {
      rounds.push({
        round,
        query: currentQuery,
        candidates: 0,
        read: 0,
        failed: 0,
        aborted: false,
        elapsedMs: Date.now() - rStart,
      });
      if (round === 1) {
        partial = true;
        reason = "Pencarian tidak tersedia";
      }
      break;
    }

    input.onProgress?.onDiscoveredSources?.(
      round,
      discovery.sources.map((s) => ({
        id: s.id,
        label: s.label,
        title: s.candidate.title || s.label,
        url: s.candidate.url,
      })),
    );

    const report = await runDeepResearch(
      { sources: discovery.sources },
      input.signal,
      {
        ...(input.onProgress?.onRead
          ? { onRead: input.onProgress.onRead }
          : {}),
        maxParallel: env.DEEP_SEARCH_PARALLEL_READS,
        perSourceTimeoutMs: env.DEEP_SEARCH_PER_PAGE_TIMEOUT_MS,
      },
    );

    const reindexed = reindexRound(
      discovery.sources,
      report,
      discovery.evidence,
      nextWId,
      input.provider?.name,
    );
    nextWId += discovery.sources.length;
    totalPages += discovery.sources.length;

    allSources.push(...reindexed.sources);
    allEvidence.push(...reindexed.evidence);
    discoveredForSources.push(...reindexed.discovered);

    // Update per sub-question status.
    const okPassages = reindexed.sources
      .filter((s) => s.status === "ok")
      .flatMap((s) => s.passages);
    const sourceIds = reindexed.sources
      .filter((s) => s.status === "ok")
      .map((s) => s.id);
    for (const sq of subQuestions) {
      const entry = subQuestionEvidence.find((e) => e.subQuestionId === sq.id)!;
      const c = coverage(sq, okPassages, sourceIds);
      if (c.ratio >= 0.75) {
        entry.status = "supported";
        entry.supportedBy = [...new Set([...entry.supportedBy, ...c.sources])];
      } else if (c.ratio >= 0.5 && entry.status === "missing") {
        entry.status = "partial";
        entry.supportedBy = [...new Set([...entry.supportedBy, ...c.sources])];
      } else if (c.ratio > 0) {
        entry.supportedBy = [...new Set([...entry.supportedBy, ...c.sources])];
      }
    }

    const roundInfo: DeepDiveRound = {
      round,
      query: currentQuery,
      candidates: discovery.candidates.length,
      read: reindexed.sources.filter((s) => s.status === "ok").length,
      failed: reindexed.sources.filter((s) => s.status === "failed").length,
      aborted: report.aborted,
      elapsedMs: Date.now() - rStart,
    };
    rounds.push(roundInfo);
    input.onProgress?.onRoundEnd?.(roundInfo);

    if (report.aborted) {
      aborted = true;
      reason = "Pembacaan halaman terhenti";
      break;
    }
    if (report.partial) partial = true;

    const gaps = subQuestions.filter((sq) => {
      const entry = subQuestionEvidence.find((e) => e.subQuestionId === sq.id)!;
      return entry.status !== "supported";
    });

    const currentSupport = subQuestionEvidence.map((e) => e.status).join(",");

    if (gaps.length === 0) break;

    if (round >= budget.maxRounds) {
      partial = true;
      reason = reason ?? "Batas putaran";
      break;
    }

    if (round > 1 && currentSupport === previousSupport) {
      partial = true;
      reason = "Tidak ada kemajuan";
      break;
    }
    previousSupport = currentSupport;

    // Susulan: satu query gabungan dari sub-pertanyaan yang kosong.
    currentQuery = gaps.map((g) => g.text).join(" ");
    logger.debug(
      {
        round,
        gaps: gaps.map((g) => g.id),
        nextQuery: currentQuery,
        pagesUsed: totalPages,
        elapsedMs: Date.now() - startedAt,
      },
      "deep-dive follow-up",
    );
  }

  // Tandai tetap partial bila ada sub-pertanyaan tidak tersentuh sama sekali.
  if (subQuestionEvidence.some((e) => e.status !== "supported")) {
    partial = true;
    reason = reason ?? "Sebagian sub-pertanyaan belum didukung bukti";
  }

  const elapsedMs = Date.now() - startedAt;
  budget.roundsUsed = rounds.length;
  budget.pagesUsed = totalPages;
  budget.elapsedMs = elapsedMs;
  budget.exhausted = partial || aborted;

  return {
    sources: allSources,
    verifications: [],
    partial,
    aborted,
    ...(reason ? { reason } : {}),
    evidence: allEvidence,
    rounds,
    subQuestions: subQuestionEvidence,
    budget,
    discoveredForSources,
  };
}
