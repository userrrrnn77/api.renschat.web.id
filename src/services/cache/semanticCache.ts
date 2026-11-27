import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { estimateTokens } from "../chat/contextBuilder.js";
import {
  buildCacheKey as buildExactCacheKey,
  CACHE_VERSION,
  fingerprintString,
} from "./promptCache.js";
import {
  createDefaultSemanticStore,
  type SemanticCacheEntry,
  type SemanticStore,
} from "./semanticStore.js";
import {
  extractStructure,
  isInformational,
  structuresMatch,
} from "./semanticStructure.js";
import type { Block } from "../blocks/schemas.js";
import type { Usage } from "../llm/nvidiaClient.js";
import type { SourcePayload } from "../rag/types.js";

// Referensi buildExactCacheKey dipertahankan agar tree-shaker tidak
// memangkas CACHE_VERSION dari modul ini jika kelak import diringkas.
void buildExactCacheKey;

export interface SemanticLookupInput {
  userId: string;
  provider: string;
  model: string;
  reasoning: string;
  maxTokens: number;
  personalityFingerprint: string;
  toolsFingerprint: string;
  generationMode: string;
  prompt: string;
}

export interface SemanticStoreInput extends SemanticLookupInput {
  answer: {
    blocks: Block[];
    usage?: Usage;
    sources?: SourcePayload[];
  };
}

export interface SemanticLookupResult {
  entry: SemanticCacheEntry;
  similarity: number;
  savedChatTokens: number;
  embeddingTokensCost: number;
  netSavedTokens: number;
}

export interface SemanticEligibilityInput {
  prompt: string;
  attachmentCount: number;
  retrievedCount: number;
  historyLength: number;
  referenceAttachmentCount: number;
  hasClarification: boolean;
  hasFileAction: boolean;
  hasTerminalIntent: boolean;
  hasMediaGeneration: boolean;
  hasPdfPlacement: boolean;
}

export interface SemanticCacheOptions {
  store?: SemanticStore;
  embed?: (text: string) => Promise<number[]>;
  threshold?: number;
  ttlSeconds?: number;
  maxEntries?: number;
  expectedDim?: number;
}

const DEFAULT_THRESHOLD = 0.9;
const DEFAULT_TTL_SEC = 7 * 24 * 60 * 60;
const DEFAULT_MAX_ENTRIES = 20;

function readPositive(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw !== undefined ? Number(raw) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function readThreshold(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw !== undefined ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, n));
}

let _defaultStore: SemanticStore | null = null;
function getDefaultStore(): SemanticStore {
  if (!_defaultStore) _defaultStore = createDefaultSemanticStore();
  return _defaultStore;
}

async function defaultEmbed(text: string): Promise<number[]> {
  const { embedTexts } = await import("../ingest/embedder.js");
  const vecs = await embedTexts([text], "query");
  const v = vecs[0];
  if (!v) throw new Error("embedding provider returned empty vector");
  return v;
}

function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

function buildGuardKey(input: {
  provider: string;
  model: string;
  reasoning: string;
  maxTokens: number;
  personalityFingerprint: string;
  toolsFingerprint: string;
  generationMode: string;
}): string {
  return fingerprintString(
    JSON.stringify([
      CACHE_VERSION,
      input.provider,
      input.model,
      input.reasoning,
      input.maxTokens,
      input.personalityFingerprint,
      input.toolsFingerprint,
      input.generationMode,
    ]),
  );
}

export function isSemanticEligible(input: SemanticEligibilityInput): boolean {
  if (!input.prompt || input.prompt.trim().length === 0) return false;
  if (input.attachmentCount > 0) return false;
  if (input.retrievedCount > 0) return false;
  if (input.historyLength > 0) return false;
  if (input.referenceAttachmentCount > 0) return false;
  if (input.hasClarification) return false;
  if (input.hasFileAction) return false;
  if (input.hasTerminalIntent) return false;
  if (input.hasMediaGeneration) return false;
  if (input.hasPdfPlacement) return false;
  if (!isInformational(input.prompt)) return false;
  const structure = extractStructure(input.prompt);
  if (structure.timeSensitive) return false;
  return true;
}

export async function lookupSemantic(
  input: SemanticLookupInput,
  opts: SemanticCacheOptions = {},
): Promise<SemanticLookupResult | null> {
  if (!env.SEMANTIC_CACHE_ENABLED && !opts.store) return null;
  if (!opts.store && !env.EMBEDDING_ENABLED) return null;

  const store = opts.store ?? getDefaultStore();
  const embed = opts.embed ?? defaultEmbed;
  const expectedDim = opts.expectedDim ?? env.EMBEDDING_DIM;
  const threshold =
    opts.threshold ??
    readThreshold("SEMANTIC_CACHE_THRESHOLD", DEFAULT_THRESHOLD);
  const maxEntries =
    opts.maxEntries ??
    readPositive("SEMANTIC_CACHE_MAX_ENTRIES", DEFAULT_MAX_ENTRIES);

  const queryStructure = extractStructure(input.prompt);
  if (queryStructure.timeSensitive) {
    logger.info(
      { metric: "semantic_cache.skip.v1", reason: "time_sensitive" },
      "semantic cache skipped (time sensitive)",
    );
    return null;
  }

  let queryVec: number[];
  try {
    queryVec = await embed(input.prompt);
  } catch (err) {
    logger.debug({ err }, "semantic cache: query embedding failed");
    return null;
  }
  if (queryVec.length !== expectedDim) {
    logger.debug(
      { expected: expectedDim, got: queryVec.length },
      "semantic cache: query embedding dim mismatch",
    );
    return null;
  }

  const ids = await store.getRecentIds(
    input.userId,
    input.provider,
    input.model,
    maxEntries,
  );
  if (ids.length === 0) {
    logger.info(
      {
        metric: "semantic_cache.miss.v1",
        reason: "no_entries",
        userId: input.userId,
        model: input.model,
      },
      "semantic cache miss",
    );
    return null;
  }

  const entries = await store.getEntries(ids);
  if (entries.length === 0) {
    logger.info(
      {
        metric: "semantic_cache.miss.v1",
        reason: "no_decodable_entries",
        userId: input.userId,
      },
      "semantic cache miss",
    );
    return null;
  }

  const guard = buildGuardKey(input);
  let best: { entry: SemanticCacheEntry; sim: number } | null = null;
  for (const entry of entries) {
    if (entry.guardKey !== guard) continue;
    if (!structuresMatch(queryStructure, entry.structure)) continue;
    if (entry.embedding.length !== queryVec.length) continue;
    const sim = cosine(queryVec, entry.embedding);
    if (sim < threshold) continue;
    if (!best || sim > best.sim) best = { entry, sim };
  }

  if (!best) {
    logger.info(
      {
        metric: "semantic_cache.miss.v1",
        reason: "below_threshold_or_guard",
        userId: input.userId,
        model: input.model,
        candidates: entries.length,
      },
      "semantic cache miss",
    );
    return null;
  }

  const usage = best.entry.answer.usage;
  const savedChatTokens =
    usage && typeof usage.total_tokens === "number" ? usage.total_tokens : 0;
  const embeddingTokensCost = Math.max(1, estimateTokens(input.prompt));
  const netSavedTokens = savedChatTokens - embeddingTokensCost;

  void store.incrementHits(best.entry.id).catch(() => {});

  logger.info(
    {
      metric: "semantic_cache.hit.v1",
      userId: input.userId,
      model: input.model,
      similarity: Number(best.sim.toFixed(4)),
      threshold,
      savedChatTokens,
      embeddingTokensCost,
      netSavedTokens,
      promptLength: input.prompt.length,
      storedAt: best.entry.createdAt,
      entryHits: best.entry.hits,
    },
    "semantic cache hit",
  );

  return {
    entry: best.entry,
    similarity: best.sim,
    savedChatTokens,
    embeddingTokensCost,
    netSavedTokens,
  };
}

export async function storeSemantic(
  input: SemanticStoreInput,
  opts: SemanticCacheOptions = {},
): Promise<void> {
  if (!env.SEMANTIC_CACHE_ENABLED && !opts.store) return;
  if (!opts.store && !env.EMBEDDING_ENABLED) return;
  if (input.answer.blocks.length === 0) return;
  if (
    input.answer.blocks.some((b) => b.type === "image" || b.type === "video")
  ) {
    return;
  }

  const structure = extractStructure(input.prompt);
  if (structure.timeSensitive) return;
  if (!isInformational(input.prompt)) return;

  const store = opts.store ?? getDefaultStore();
  const embed = opts.embed ?? defaultEmbed;
  const expectedDim = opts.expectedDim ?? env.EMBEDDING_DIM;
  const ttlSec =
    opts.ttlSeconds ??
    readPositive("SEMANTIC_CACHE_TTL_SECONDS", DEFAULT_TTL_SEC);
  const maxEntries =
    opts.maxEntries ??
    readPositive("SEMANTIC_CACHE_MAX_ENTRIES", DEFAULT_MAX_ENTRIES);

  let queryVec: number[];
  try {
    queryVec = await embed(input.prompt);
  } catch (err) {
    logger.debug({ err }, "semantic cache: store embedding failed");
    return;
  }
  if (queryVec.length !== expectedDim) return;

  const createdAt = Date.now();
  const id = `${input.userId}:${createdAt.toString(36)}:${Math.random().toString(36).slice(2, 10)}`;

  const entry: SemanticCacheEntry = {
    id,
    userId: input.userId,
    provider: input.provider,
    model: input.model,
    reasoning: input.reasoning,
    maxTokens: input.maxTokens,
    personalityFingerprint: input.personalityFingerprint,
    toolsFingerprint: input.toolsFingerprint,
    generationMode: input.generationMode,
    guardKey: buildGuardKey(input),
    prompt: input.prompt,
    structure,
    embedding: queryVec,
    answer: {
      blocks: input.answer.blocks,
      ...(input.answer.usage !== undefined
        ? { usage: input.answer.usage }
        : {}),
      ...(input.answer.sources !== undefined
        ? { sources: input.answer.sources }
        : {}),
    },
    createdAt,
    hits: 0,
  };

  await store.putEntry(entry, ttlSec);
  await store.addToIndex(
    input.userId,
    input.provider,
    input.model,
    id,
    createdAt,
  );
  await store.trimIndex(input.userId, input.provider, input.model, maxEntries);

  logger.info(
    {
      metric: "semantic_cache.store.v1",
      userId: input.userId,
      model: input.model,
      ttlSec,
      maxEntries,
      id,
    },
    "semantic cache stored",
  );
}

export function resetSemanticCacheForTests(): void {
  _defaultStore = null;
}
