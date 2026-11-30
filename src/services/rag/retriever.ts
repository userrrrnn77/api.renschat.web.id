// src/services/rag/retriever.ts
import { Types } from "mongoose";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { ChunkModel } from "../../models/Chunk.js";
import { FileDocModel } from "../../models/FileDoc.js";
import { embedTexts } from "../ingest/embedder.js";
import { getVectorStore } from "./vectorStore.js";
import type { RetrievedChunk, RetrieveOptions } from "./types.js";
import {
  classifyPromptComplexity,
  decideRetrieval,
} from "./promptComplexity.js";
import { resolveFollowUp } from "./queryRewrite.js";
import { rerankTopK } from "./reranker.js";

const RRF_K = 60;

// Phase 5 — pola identifier ketat. Lihat docs/phase5-vector-store-decision.md.
const IDENTIFIER_EXT =
  "ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|kts|rb|php|swift|ex|exs|zig|cr|nim|ml|mli|hs|vue|svelte|astro|ipynb|md|mdx|json|jsonc|ya?ml|toml|sh|bash|zsh|sql";
const IDENTIFIER_PATH_RE = new RegExp(
  `(?:^|[\\s\`'"([])((?:[\\w.-]+\\/)*[\\w.-]+\\.(?:${IDENTIFIER_EXT}))\\b`,
  "g",
);
const IDENTIFIER_ERROR_RE =
  /\b(?:TS\d{4}|E\d{3,5}|PY\d{4}|C\d{4}|error\[E\d+\]|[A-Z][A-Za-z]+(?:Error|Exception)|ENOENT|BorrowError)\b/g;
const IDENTIFIER_BACKTICK_RE = /`([a-zA-Z_][\w./:-]{3,120})`/g;
const IDENTIFIER_LIMIT_MULTIPLIER = 2;

interface RawTextChunk {
  _id: Types.ObjectId;
  fileId: Types.ObjectId;
  idx: number;
  text: string;
}

function buildBaseFilter(opts: RetrieveOptions): Record<string, unknown> {
  const f: Record<string, unknown> = { sessionId: opts.sessionId };
  if (opts.fileIds && opts.fileIds.length > 0) {
    f.fileId = {
      $in: opts.fileIds
        .filter((id) => Types.ObjectId.isValid(id))
        .map((id) => new Types.ObjectId(id)),
    };
  } else if (opts.excludeFileIds && opts.excludeFileIds.length > 0) {
    f.fileId = {
      $nin: opts.excludeFileIds
        .filter((id) => Types.ObjectId.isValid(id))
        .map((id) => new Types.ObjectId(id)),
    };
  }
  return f;
}

async function resolveQueryVec(
  question: string,
  opts: RetrieveOptions,
): Promise<number[] | null> {
  if (opts.signal?.aborted) return null;
  if (opts.queryVec !== undefined) {
    try {
      return await opts.queryVec;
    } catch (err) {
      if (opts.signal?.aborted) return null;
      logger.warn({ err }, "queryVec promise rejected; text-only fallback");
      return null;
    }
  }
  if (!env.EMBEDDING_ENABLED) return null;
  try {
    const vecs = await embedTexts([question], "query", opts.signal);
    return vecs[0] ?? null;
  } catch (err) {
    if (opts.signal?.aborted) return null;
    logger.warn({ err }, "query embedding failed; text-only fallback");
    return null;
  }
}

export function extractIdentifiers(question: string): string[] {
  if (!question) return [];
  const found = new Set<string>();
  for (const m of question.matchAll(IDENTIFIER_PATH_RE)) {
    if (m[1]) found.add(m[1]);
  }
  for (const m of question.matchAll(IDENTIFIER_ERROR_RE)) found.add(m[0]);
  for (const m of question.matchAll(IDENTIFIER_BACKTICK_RE)) {
    if (m[1] && m[1].length >= 4) found.add(m[1]);
  }
  return [...found].slice(0, 6);
}

interface Merged {
  chunkId: Types.ObjectId;
  fileId: Types.ObjectId;
  idx: number;
  text: string;
  rrf: number;
  inSemantic: boolean;
  inText: boolean;
  inIdentifier: boolean;
  sim?: number;
}

export interface RankedChannelItem {
  chunkId: Types.ObjectId;
  fileId: Types.ObjectId;
  idx: number;
  text: string;
  sim?: number;
}

export interface MergeInput {
  semantic: RankedChannelItem[];
  text: RankedChannelItem[];
  identifier: RankedChannelItem[];
  topK: number;
  minSim: number;
  identifierWeight: number;
}

export function mergeRankedChannels(input: MergeInput): Merged[] {
  const merged = new Map<string, Merged>();

  const add = (
    list: RankedChannelItem[],
    weight: number,
    marker: "inSemantic" | "inText" | "inIdentifier",
  ) => {
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const id = String(item.chunkId);
      const contribution = weight / (RRF_K + i + 1);
      const existing = merged.get(id);
      if (existing) {
        existing.rrf += contribution;
        existing[marker] = true;
        if (
          item.sim !== undefined &&
          (existing.sim === undefined || item.sim > existing.sim)
        ) {
          existing.sim = item.sim;
        }
      } else {
        merged.set(id, {
          chunkId: item.chunkId,
          fileId: item.fileId,
          idx: item.idx,
          text: item.text,
          rrf: contribution,
          inSemantic: marker === "inSemantic",
          inText: marker === "inText",
          inIdentifier: marker === "inIdentifier",
          ...(item.sim !== undefined ? { sim: item.sim } : {}),
        });
      }
    }
  };

  add(input.semantic, 1, "inSemantic");
  add(input.text, 1, "inText");
  add(input.identifier, input.identifierWeight, "inIdentifier");

  const kept: Merged[] = [];
  for (const m of merged.values()) {
    const semanticOnlyBelowThreshold =
      m.inSemantic &&
      !m.inText &&
      !m.inIdentifier &&
      m.sim !== undefined &&
      m.sim < input.minSim;
    if (semanticOnlyBelowThreshold) continue;
    kept.push(m);
  }

  kept.sort((a, b) => b.rrf - a.rrf);
  return kept.slice(0, input.topK);
}

/**
 * Hybrid retrieval (vector + $text) dengan Reciprocal Rank Fusion.
 * Source tunggal kebenaran untuk tool `search_attachment` dan pipeline RAG.
 * Abort signal dihormati: return [] (tidak throw) saat user cancel.
 */
export async function retrieveRelevantChunks(
  question: string,
  opts: RetrieveOptions,
): Promise<RetrievedChunk[]> {
  if (opts.signal?.aborted) return [];

  const topK = opts.topK ?? env.RAG_TOP_K;
  const minSim = opts.minSim ?? env.RAG_MIN_SIM;
  const identifierWeight = env.RAG_IDENTIFIER_WEIGHT;
  const baseFilter = buildBaseFilter(opts);

  // 1. Phase 5 — query rewriting (opt-in). Resolve "yang kedua" dkk ke
  // nama lampiran sebelumnya. `rewrite.question` dipakai KHUSUS untuk
  // identifier extraction; embedding tetap memakai query asli agar
  // tidak mencemari distribusi vektor.
  let identifierQuery = question;
  let rewriteReason: "ordinal_attachment" | "none" = "none";
  if (env.RAG_QUERY_REWRITE_ENABLED && opts.history && opts.history.length > 0) {
    try {
      const rw = await resolveFollowUp(question, opts.history);
      if (rw.reason !== "none") {
        identifierQuery = rw.question;
        rewriteReason = rw.reason;
      }
    } catch (err) {
      logger.debug({ err }, "query rewrite failed; using original question");
    }
  }
  if (opts.signal?.aborted) return [];

  // 2. Semantic
  const queryVec = await resolveQueryVec(question, opts);
  const semanticRanked: Array<{
    chunkId: Types.ObjectId;
    fileId: Types.ObjectId;
    idx: number;
    text: string;
    sim: number;
  }> = [];
  if (queryVec) {
    const vs = getVectorStore();
    const results = await vs.search(
      queryVec,
      baseFilter,
      topK * 3,
      opts.signal,
    );
    for (const r of results) {
      semanticRanked.push({
        chunkId: r.chunkId,
        fileId: r.fileId,
        idx: r.idx,
        text: r.text,
        sim: r.sim,
      });
    }
  }

  if (opts.signal?.aborted) return [];

  // 3. Text search — pertahankan query asli (lexical fallback saat
  // embedding unavailable).
  let textRanked: RawTextChunk[] = [];
  try {
    textRanked = (await ChunkModel.find(
      { ...baseFilter, $text: { $search: question } },
      { score: { $meta: "textScore" } },
    )
      .select({ fileId: 1, idx: 1, text: 1 })
      .sort({ score: { $meta: "textScore" } })
      .limit(topK * 3)
      .lean()) as unknown as RawTextChunk[];
  } catch (err) {
    logger.debug({ err }, "text search failed");
  }

  if (!queryVec && textRanked.length > 0) {
    logger.info(
      {
        sessionId: opts.sessionId.toString(),
        textHits: textRanked.length,
      },
      "retrieval text-only fallback (no query vector)",
    );
  }

  // 4. Identifier exact match (Phase 5). Batas: 6 token, topK×2.
  let identifierRanked: RawTextChunk[] = [];
  const identifiers = extractIdentifiers(identifierQuery);
  if (identifiers.length > 0 && !opts.signal?.aborted) {
    try {
      const escaped = identifiers
        .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("|");
      identifierRanked = (await ChunkModel.find({
        ...baseFilter,
        text: new RegExp(escaped, "i"),
      })
        .select({ fileId: 1, idx: 1, text: 1 })
        .sort({ _id: -1 })
        .limit(topK * IDENTIFIER_LIMIT_MULTIPLIER)
        .lean()) as unknown as RawTextChunk[];
    } catch (err) {
      logger.debug({ err }, "identifier search failed; continuing");
    }
  }

  if (opts.signal?.aborted) return [];

  // 5. Weighted RRF merge.
  const merged = mergeRankedChannels({
    semantic: semanticRanked.map((s) => ({
      chunkId: s.chunkId,
      fileId: s.fileId,
      idx: s.idx,
      text: s.text,
      sim: s.sim,
    })),
    text: textRanked.map((t) => ({
      chunkId: t._id,
      fileId: t.fileId,
      idx: t.idx,
      text: t.text,
    })),
    identifier: identifierRanked.map((t) => ({
      chunkId: t._id,
      fileId: t.fileId,
      idx: t.idx,
      text: t.text,
    })),
    topK,
    minSim,
    identifierWeight,
  });

  // 6. Join nama file.
  const fileIds = [...new Set(merged.map((c) => String(c.fileId)))];
  const fileDocs = await FileDocModel.find({ _id: { $in: fileIds } })
    .select({ _id: 1, name: 1 })
    .lean();
  const nameMap = new Map(fileDocs.map((d) => [String(d._id), d.name]));

  let final: RetrievedChunk[] = merged.map((m) => ({
    chunkId: String(m.chunkId),
    fileId: String(m.fileId),
    fileName: nameMap.get(String(m.fileId)) ?? "unknown",
    idx: m.idx,
    text: m.text,
    ...(m.sim !== undefined ? { sim: m.sim } : {}),
    rrf: m.rrf,
    source:
      m.inSemantic && (m.inText || m.inIdentifier)
        ? "both"
        : m.inSemantic
          ? "semantic"
          : "text",
  }));

  // 7. Phase 5 — reranker top-k berbatas (opt-in, default off).
  let reranked = false;
  if (
    env.RAG_RERANK_ENABLED &&
    final.length > topK &&
    !opts.signal?.aborted
  ) {
    const candidates = final.slice(
      0,
      Math.max(topK, env.RAG_RERANK_CANDIDATES),
    );
    const start = Date.now();
    try {
      final = await rerankTopK({
        question,
        candidates,
        topK,
        model: env.MODEL_FAST,
        signal: opts.signal,
        timeoutMs: env.RAG_RERANK_TIMEOUT_MS,
      });
      reranked = true;
    } catch (err) {
      logger.debug({ err }, "reranker failed; keeping RRF order");
    }
    logger.info(
      {
        metric: "rag.rerank.v1",
        sessionId: String(opts.sessionId),
        candidates: candidates.length,
        topK,
        latencyMs: Date.now() - start,
        reranked,
      },
      "rag rerank",
    );
  }

  // 8. Phase 5 — metrik retrieval untuk benchmark produksi.
  logger.info(
    {
      metric: "rag.retrieve.v1",
      sessionId: String(opts.sessionId),
      queryRewrite: rewriteReason,
      identifiersExtracted: identifiers.length,
      semanticHits: semanticRanked.length,
      textHits: textRanked.length,
      identifierHits: identifierRanked.length,
      finalTop: final.length,
      topK,
      minSim,
      identifierWeight,
      reranked,
    },
    "rag retrieve",
  );

  return final;
}

export function shouldRetrieve(input: {
  text: string;
  attachmentIds: string[];
  files: Array<{ _id: unknown; status: string }>;
  enabled: boolean;
}): boolean {
  if (!env.RAG_SMART_EMBEDDING) {
    // Legacy behavior (Phase 3): retrieve selama ada file ready dan teks >= 8.
    if (!input.enabled) return false;
    if (input.text.length < 8) return false;
    const inlined = new Set(input.attachmentIds);
    return input.files.some(
      (f) => f.status === "ready" && !inlined.has(String(f._id)),
    );
  }

  if (!input.enabled) return false;
  if (input.text.length < 8) return false;

  const complexity = classifyPromptComplexity({
    text: input.text,
    attachmentIds: input.attachmentIds,
  });

  return decideRetrieval({
    complexity: complexity.category,
    files: input.files,
    attachmentIds: input.attachmentIds,
    enabled: input.enabled,
  }).needsRetrieval;
}
