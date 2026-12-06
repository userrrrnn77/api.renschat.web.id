// src/services/rag/vectorStore.ts
import { Types } from "mongoose";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { ChunkModel } from "../../models/Chunk.js";
import { ChunkVectorModel } from "../../models/ChunkVector.js";
import {
  estimateVectorBytes,
  scoreVectorCandidates,
  type ScoredVector,
} from "./vectorMath.js";
import { getTurboVecClient } from "./turboVecClient.js";

// Phase 5 — scan limit bisa diatur via env untuk benchmark sebelum
// memutuskan migrasi vector store. Default tetap 2000. Biaya RAM
// per source = scanLimit × EMBEDDING_DIM × 8 byte (dengan default
// saat ini 4096 dim ≈ 65 MB/source).
const EMBEDDING_SCAN_LIMIT = env.RAG_VECTOR_SCAN_LIMIT;

export interface VectorSearchResult {
  chunkId: Types.ObjectId;
  fileId: Types.ObjectId;
  idx: number;
  text: string;
  sim: number;
}

export interface VectorStore {
  search(
    queryVec: number[],
    filter: Record<string, unknown>,
    limit: number,
    signal?: AbortSignal,
  ): Promise<VectorSearchResult[]>;
}

interface RawVectorChunk {
  chunkId: Types.ObjectId;
  fileId: Types.ObjectId;
  idx: number;
  embedding?: number[];
}

interface RawLegacyChunk {
  _id: Types.ObjectId;
  fileId: Types.ObjectId;
  idx: number;
  embedding?: number[];
}

interface RawTextChunk {
  _id: Types.ObjectId;
  fileId: Types.ObjectId;
  idx: number;
  text: string;
}

// Phase 6C — text hydration must re-apply the caller's scope filter.
// A ChunkVector row that survives from a session the caller did not
// authorize (stale data, migration remnant) must not be turned into a
// text result. Dropping out-of-scope rows here is the invariant; the
// vector was scored against a candidate the caller did not permit.
async function hydrateChunkText(
  ids: Types.ObjectId[],
  filter: Record<string, unknown>,
  source: "mongo" | "atlas",
): Promise<Map<string, RawTextChunk>> {
  if (ids.length === 0) return new Map();
  const rows = (await ChunkModel.find({ _id: { $in: ids }, ...filter })
    .select({ _id: 1, fileId: 1, idx: 1, text: 1 })
    .lean()) as unknown as RawTextChunk[];
  if (rows.length !== ids.length) {
    logger.warn(
      {
        metric: "rag.vector.hydrate.v1",
        source,
        requested: ids.length,
        hydrated: rows.length,
        droppedByScope: ids.length - rows.length,
      },
      "vector text hydration dropped out-of-scope chunks",
    );
  }
  return new Map(rows.map((d) => [String(d._id), d]));
}

class MongoVectorStore implements VectorStore {
  async search(
    queryVec: number[],
    filter: Record<string, unknown>,
    limit: number,
    signal?: AbortSignal,
  ): Promise<VectorSearchResult[]> {
    if (signal?.aborted) return [];
    if (queryVec.length !== env.EMBEDDING_DIM) return [];

    const startedAt = Date.now();

    const vectorCandidates = (await ChunkVectorModel.find({
      ...filter,
      embeddingModel: env.EMBEDDING_MODEL,
      dimension: env.EMBEDDING_DIM,
    })
      .select({ chunkId: 1, fileId: 1, idx: 1, embedding: 1 })
      .sort({ _id: -1 })
      .limit(EMBEDDING_SCAN_LIMIT)
      .lean()) as unknown as RawVectorChunk[];

    if (signal?.aborted) return [];

    const legacyCandidates = (await ChunkModel.find({
      ...filter,
      embedding: { $exists: true },
      embeddingModel: env.EMBEDDING_MODEL,
    })
      .select({ _id: 1, fileId: 1, idx: 1, embedding: 1 })
      .sort({ _id: -1 })
      .limit(EMBEDDING_SCAN_LIMIT)
      .lean()) as unknown as RawLegacyChunk[];

    if (signal?.aborted) return [];

    const scoredNew = scoreVectorCandidates(
      queryVec,
      vectorCandidates,
      env.EMBEDDING_DIM,
      "vector",
    );
    const scoredLegacy = scoreVectorCandidates(
      queryVec,
      legacyCandidates.map((c) => ({
        chunkId: c._id,
        fileId: c.fileId,
        idx: c.idx,
        ...(c.embedding !== undefined ? { embedding: c.embedding } : {}),
      })),
      env.EMBEDDING_DIM,
      "legacy",
    );

    const byChunk = new Map<string, ScoredVector>();
    for (const candidate of [...scoredNew, ...scoredLegacy]) {
      const key = String(candidate.chunkId);
      const prev = byChunk.get(key);
      if (!prev || candidate.sim > prev.sim) byChunk.set(key, candidate);
    }

    const scored = [...byChunk.values()].sort((a, b) => b.sim - a.sim);
    const top = scored.slice(0, limit);

    const ids = top.map((c) => c.chunkId);
    const textById = await hydrateChunkText(ids, filter, "mongo");

    const results: VectorSearchResult[] = [];
    for (const candidate of top) {
      const doc = textById.get(String(candidate.chunkId));
      if (!doc) continue;
      results.push({
        chunkId: candidate.chunkId,
        fileId: candidate.fileId,
        idx: candidate.idx,
        text: doc.text,
        sim: candidate.sim,
      });
    }

    const latencyMs = Date.now() - startedAt;
    const bytesRead =
      estimateVectorBytes(vectorCandidates.length, env.EMBEDDING_DIM) +
      estimateVectorBytes(legacyCandidates.length, env.EMBEDDING_DIM);

    // Phase 5 — surface kapan scan limit benar-benar memotong kandidat.
    // Kalau `scanLimitHit` sering true di produksi, recall untuk chunk
    // lama turun. Lihat docs/phase5-vector-store-decision.md untuk
    // analisis dan opsi mitigasi (tanpa migrasi wajib).
    const scanLimitHit =
      vectorCandidates.length >= EMBEDDING_SCAN_LIMIT ||
      legacyCandidates.length >= EMBEDDING_SCAN_LIMIT;

    logger.info(
      {
        metric: "rag.vector.search.v1",
        candidatesNew: vectorCandidates.length,
        candidatesLegacy: legacyCandidates.length,
        candidatesScored: scored.length,
        bytesRead,
        latencyMs,
        returned: results.length,
        scanLimit: EMBEDDING_SCAN_LIMIT,
        scanLimitHit,
        embeddingModel: env.EMBEDDING_MODEL,
        dimension: env.EMBEDDING_DIM,
      },
      "vector search",
    );

    return results;
  }
}

// ── Atlas native adapter (Phase 6C) ───────────────────────────
// Activated by env.RAG_VECTOR_STORE=atlas. See
// docs/phase6c-atlas-vector-index.md. Never assumes the index exists:
// probes readiness, caches the result for RAG_ATLAS_READY_CHECK_MS,
// and falls back to MongoVectorStore when RAG_ATLAS_ALLOW_FALLBACK is
// true. On error the readiness cache is invalidated and the next call
// re-probes.
export class AtlasVectorStore implements VectorStore {
  private readonly fallback = new MongoVectorStore();
  private ready: boolean | null = null;
  private lastCheckAt = 0;
  private lastError: string | null = null;

  async search(
    queryVec: number[],
    filter: Record<string, unknown>,
    limit: number,
    signal?: AbortSignal,
  ): Promise<VectorSearchResult[]> {
    if (signal?.aborted) return [];
    if (queryVec.length !== env.EMBEDDING_DIM) return [];

    const ready = await this.checkReady();
    if (!ready) {
      if (env.RAG_ATLAS_ALLOW_FALLBACK) {
        logger.info(
          {
            metric: "rag.vector.atlas.not-ready",
            reason: this.lastError,
            fallback: "mongo",
          },
          "atlas vector search not ready; falling back to mongo",
        );
        return this.fallback.search(queryVec, filter, limit, signal);
      }
      return [];
    }

    try {
      return await this.atlasSearch(queryVec, filter, limit, signal);
    } catch (err) {
      this.ready = false;
      this.lastCheckAt = 0;
      this.lastError = err instanceof Error ? err.message : String(err);
      logger.warn(
        { err, metric: "rag.vector.atlas.failed" },
        "atlas vector search failed; invalidating readiness cache",
      );
      if (env.RAG_ATLAS_ALLOW_FALLBACK) {
        return this.fallback.search(queryVec, filter, limit, signal);
      }
      return [];
    }
  }

  private async checkReady(): Promise<boolean> {
    const now = Date.now();
    if (
      this.ready !== null &&
      now - this.lastCheckAt < env.RAG_ATLAS_READY_CHECK_MS
    ) {
      return this.ready;
    }

    const indexName = env.RAG_ATLAS_INDEX_NAME;
    if (!indexName) {
      this.ready = false;
      this.lastError = "RAG_ATLAS_INDEX_NAME missing";
      this.lastCheckAt = now;
      return false;
    }

    // Primary probe: list search indexes (MongoDB 7.0.2+). If the server
    // does not support the stage (plain MongoDB, older Atlas tier), fall
    // through to a $vectorSearch probe.
    try {
      // $listSearchIndexes is MongoDB 7.0.2+ and not yet in the driver's
      // PipelineStage union. Cast through unknown; the runtime accepts it.
      const pipeline = [
        { $listSearchIndexes: {} },
      ] as unknown as Parameters<typeof ChunkVectorModel.aggregate>[0];
      const rows = (await ChunkVectorModel.aggregate(pipeline)) as Array<{
        name?: string;
        queryable?: boolean;
        status?: string;
      }>;
      const match = rows.find((r) => r.name === indexName);
      this.ready = Boolean(match && match.queryable);
      this.lastError = !match
        ? `index ${indexName} not found`
        : match.queryable
          ? null
          : `index ${indexName} not queryable (status=${
              match.status ?? "unknown"
            })`;
      this.lastCheckAt = now;
      return this.ready;
    } catch {
      /* fall through to $vectorSearch probe */
    }

    try {
      await ChunkVectorModel.aggregate([
        {
          $vectorSearch: {
            index: indexName,
            path: "embedding",
            queryVector: new Array(env.EMBEDDING_DIM).fill(0),
            numCandidates: 1,
            limit: 1,
            filter: {},
          },
        },
        { $limit: 1 },
        { $project: { _id: 0 } },
      ]);
      this.ready = true;
      this.lastError = null;
      this.lastCheckAt = now;
      return true;
    } catch (probeErr) {
      this.ready = false;
      this.lastError =
        probeErr instanceof Error ? probeErr.message : String(probeErr);
      this.lastCheckAt = now;
      logger.warn(
        { probeErr, metric: "rag.vector.atlas.probe" },
        "atlas readiness probe failed",
      );
      return false;
    }
  }

  private async atlasSearch(
    queryVec: number[],
    filter: Record<string, unknown>,
    limit: number,
    signal?: AbortSignal,
  ): Promise<VectorSearchResult[]> {
    const startedAt = Date.now();
    const indexName = env.RAG_ATLAS_INDEX_NAME;
    if (!indexName) return [];
    const numCandidates = Math.max(
      limit * env.RAG_ATLAS_NUM_CANDIDATES_MULTIPLIER,
      limit,
    );

    const rows = (await ChunkVectorModel.aggregate([
      {
        $vectorSearch: {
          index: indexName,
          path: "embedding",
          queryVector: queryVec,
          numCandidates,
          limit,
          filter: {
            ...filter,
            embeddingModel: env.EMBEDDING_MODEL,
            dimension: env.EMBEDDING_DIM,
          },
        },
      },
      {
        $project: {
          _id: 0,
          chunkId: 1,
          fileId: 1,
          idx: 1,
          sim: { $meta: "vectorSearchScore" },
        },
      },
    ])) as Array<{
      chunkId: Types.ObjectId;
      fileId: Types.ObjectId;
      idx: number;
      sim: number;
    }>;

    if (signal?.aborted) return [];

    const textById = await hydrateChunkText(
      rows.map((r) => r.chunkId),
      filter,
      "atlas",
    );

    const results: VectorSearchResult[] = [];
    for (const row of rows) {
      const doc = textById.get(String(row.chunkId));
      if (!doc) continue;
      results.push({
        chunkId: row.chunkId,
        fileId: row.fileId,
        idx: row.idx,
        text: doc.text,
        sim: row.sim,
      });
    }

    logger.info(
      {
        metric: "rag.vector.search.v1",
        source: "atlas",
        candidatesNew: rows.length,
        candidatesLegacy: 0,
        candidatesScored: rows.length,
        bytesRead: 0,
        latencyMs: Date.now() - startedAt,
        returned: results.length,
        numCandidates,
        index: indexName,
        embeddingModel: env.EMBEDDING_MODEL,
        dimension: env.EMBEDDING_DIM,
      },
      "vector search (atlas)",
    );

    return results;
  }
}

// ── Phase 4 — TurboVec lookup + shadow wrapper ────────────────
//
// Shadow installs at the VectorStore.search boundary. It always returns
// the primary (Mongo/Atlas) result; the TurboVec lookup runs in the
// background, sampled and bounded, to collect paired metrics. The
// lookup helper is designed to be reused by Phase 5 when TurboVec
// becomes primary.

type TurboVecModeLookup = "off" | "shadow" | "primary";

function readTurboVecMode(): TurboVecModeLookup {
  const raw = (process.env.TURBOVEC_MODE ?? "off").toLowerCase();
  const socket = process.env.TURBOVEC_SOCKET_PATH ?? "";
  if (raw === "shadow" && socket.startsWith("/")) return "shadow";
  if (raw === "primary" && socket.startsWith("/")) return "primary";
  return "off";
}

function readIntEnv(
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}

function readFloatEnv(
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}

function combineSignals(
  a?: AbortSignal,
  b?: AbortSignal,
): AbortSignal | undefined {
  if (!a) return b;
  if (!b) return a;
  if (a.aborted) return a;
  if (b.aborted) return b;
  const ctrl = new AbortController();
  const onA = (): void => ctrl.abort(a.reason);
  const onB = (): void => ctrl.abort(b.reason);
  a.addEventListener("abort", onA, { once: true });
  b.addEventListener("abort", onB, { once: true });
  return ctrl.signal;
}

function cosineSim(a: number[], b: number[]): number {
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

const HEX_OBJECT_ID = /^[a-f0-9]{24}$/i;

interface MappedTurboVecFilter {
  sessionId: string;
  fileIds?: string[];
}

function coerceHexObjectId(value: unknown): string | null {
  if (typeof value === "string") {
    return HEX_OBJECT_ID.test(value) ? value.toLowerCase() : null;
  }
  if (value instanceof Types.ObjectId) {
    return value.toHexString();
  }
  if (
    value !== null &&
    typeof value === "object" &&
    "toHexString" in value &&
    typeof (value as { toHexString: unknown }).toHexString === "function"
  ) {
    try {
      const s = (value as { toHexString: () => string }).toHexString();
      return HEX_OBJECT_ID.test(s) ? s.toLowerCase() : null;
    } catch {
      return null;
    }
  }
  return null;
}

function mapFilterForTurboVec(
  filter: Record<string, unknown>,
): { mapped: MappedTurboVecFilter | null; reason: string } {
  // Reject unsupported filter shapes first. Otherwise a filter without a
  // top-level sessionId (e.g. `{ $or: [...] }`) would be reported as
  // `invalid_sessionId`, which hides the real problem from the caller.
  for (const key of Object.keys(filter)) {
    if (key !== "sessionId" && key !== "fileId") {
      return { mapped: null, reason: `unsupported_filter_key_${key}` };
    }
  }

  // Accept ObjectId or hex string. MongoVectorStore uses the caller's
  // filter unchanged, so production callers pass ObjectId; TurboVec works
  // with hex strings — coerce at this boundary, not downstream.
  const sid = coerceHexObjectId(filter.sessionId);
  if (!sid) {
    return { mapped: null, reason: "invalid_sessionId" };
  }

  let fileIds: string[] | undefined;
  const fid = filter.fileId;
  if (fid !== undefined) {
    if (typeof fid === "string" || fid instanceof Types.ObjectId) {
      const hex = coerceHexObjectId(fid);
      if (!hex) return { mapped: null, reason: "invalid_fileId" };
      fileIds = [hex];
    } else if (fid && typeof fid === "object" && "$in" in fid) {
      const arr = (fid as { $in: unknown }).$in;
      if (!Array.isArray(arr)) {
        return { mapped: null, reason: "invalid_fileId_in" };
      }
      const ids: string[] = [];
      for (const v of arr) {
        const hex = coerceHexObjectId(v);
        if (!hex) return { mapped: null, reason: "invalid_fileId_in_entry" };
        ids.push(hex);
      }
      fileIds = ids;
    } else {
      return { mapped: null, reason: "unsupported_fileId_shape" };
    }
  }

  return {
    mapped: fileIds ? { sessionId: sid, fileIds } : { sessionId: sid },
    reason: "ok",
  };
}

export interface TurboVecLookupMetadata {
  filterMapped: boolean;
  rejectReason: string;
  eligibleFiles: number;
  requestedFiles: number;
  candidatesReturned: number;
  hydrated: number;
  droppedByScope: number;
  rerankCount: number;
  rerankCostMs: number;
  error: string | null;
  timedOut: boolean;
}

export interface TurboVecLookupOutcome {
  results: VectorSearchResult[];
  metadata: TurboVecLookupMetadata;
}

/**
 * Reusable TurboVec lookup with authorized hydration.
 *
 * Scope resolution comes ONLY from the caller's `filter`: we ask the
 * sidecar which files it holds for that session, intersect with the
 * caller's requested file set, and then re-apply the caller's filter
 * during Mongo hydration so that out-of-scope chunkIds cannot leak —
 * even if the sidecar shard is stale or cross-session.
 *
 * Reranks the shortlist with the original Mongo vectors so that the
 * returned `sim` values match what an exact-cosine store would produce.
 * The rerank cost is reported in `metadata.rerankCostMs`.
 */
export async function turboVecLookup(
  queryVec: number[],
  filter: Record<string, unknown>,
  limit: number,
  signal?: AbortSignal,
): Promise<TurboVecLookupOutcome> {
  const meta: TurboVecLookupMetadata = {
    filterMapped: false,
    rejectReason: "unknown",
    eligibleFiles: 0,
    requestedFiles: 0,
    candidatesReturned: 0,
    hydrated: 0,
    droppedByScope: 0,
    rerankCount: 0,
    rerankCostMs: 0,
    error: null,
    timedOut: false,
  };

  const client = getTurboVecClient();
  if (!client.isEnabled()) {
    meta.rejectReason = "turbovec_disabled";
    return { results: [], metadata: meta };
  }
  if (signal?.aborted) {
    meta.timedOut = true;
    return { results: [], metadata: meta };
  }
  if (queryVec.length !== env.EMBEDDING_DIM) {
    meta.rejectReason = "query_dim_mismatch";
    return { results: [], metadata: meta };
  }

  const mapped = mapFilterForTurboVec(filter);
  if (!mapped.mapped) {
    meta.rejectReason = mapped.reason;
    return { results: [], metadata: meta };
  }
  meta.filterMapped = true;
  meta.rejectReason = "ok";

  let eligible: Array<{ fileId: string; count: number; dim: number }>;
  try {
    eligible = await client.listFiles({
      sessionId: mapped.mapped.sessionId,
      embeddingModel: env.EMBEDDING_MODEL,
      signal,
    });
  } catch (err) {
    meta.error = err instanceof Error ? err.message : String(err);
    if (signal?.aborted) meta.timedOut = true;
    return { results: [], metadata: meta };
  }

  const eligibleIds = new Set(eligible.map((f) => f.fileId));
  let toSearch: string[];
  if (mapped.mapped.fileIds) {
    meta.requestedFiles = mapped.mapped.fileIds.length;
    toSearch = mapped.mapped.fileIds.filter((id) => eligibleIds.has(id));
  } else {
    toSearch = eligible.map((f) => f.fileId);
    meta.requestedFiles = toSearch.length;
  }
  meta.eligibleFiles = toSearch.length;
  if (toSearch.length === 0) return { results: [], metadata: meta };

  let hits: Array<{ chunkId: string; fileId: string; idx: number; sim: number }>;
  try {
    hits = await client.search({
      sessionId: mapped.mapped.sessionId,
      embeddingModel: env.EMBEDDING_MODEL,
      dim: env.EMBEDDING_DIM,
      query: queryVec,
      fileIds: toSearch,
      k: Math.max(1, limit),
      signal,
    });
  } catch (err) {
    meta.error = err instanceof Error ? err.message : String(err);
    if (signal?.aborted) meta.timedOut = true;
    return { results: [], metadata: meta };
  }
  meta.candidatesReturned = hits.length;
  if (hits.length === 0) return { results: [], metadata: meta };

  const chunkIds = hits.map((h) => new Types.ObjectId(h.chunkId));
  const hydrated = (await ChunkModel.find({ _id: { $in: chunkIds }, ...filter })
    .select({ _id: 1, fileId: 1, idx: 1, text: 1 })
    .lean()) as unknown as RawTextChunk[];
  meta.hydrated = hydrated.length;
  meta.droppedByScope = hits.length - hydrated.length;
  const byId = new Map(hydrated.map((d) => [String(d._id), d]));

  // Rerank shortlist with original Mongo vectors so `sim` matches an
  // exact-cosine store. Cost is measured (rerankCount × EMBEDDING_DIM).
  const rerankStart = Date.now();
  const rerankIds = hydrated.map((d) => d._id);
  const rerankByChunk = new Map<string, number[]>();
  if (rerankIds.length > 0) {
    const cv = (await ChunkVectorModel.find({
      chunkId: { $in: rerankIds },
      embeddingModel: env.EMBEDDING_MODEL,
      dimension: env.EMBEDDING_DIM,
    })
      .select({ chunkId: 1, embedding: 1 })
      .lean()) as unknown as Array<{
      chunkId: Types.ObjectId;
      embedding: number[];
    }>;
    for (const r of cv) rerankByChunk.set(String(r.chunkId), r.embedding);
    const legacy = (await ChunkModel.find({
      _id: { $in: rerankIds },
      embedding: { $exists: true },
      embeddingModel: env.EMBEDDING_MODEL,
    })
      .select({ _id: 1, embedding: 1 })
      .lean()) as unknown as Array<{
      _id: Types.ObjectId;
      embedding: number[];
    }>;
    for (const r of legacy) {
      const key = String(r._id);
      if (!rerankByChunk.has(key)) rerankByChunk.set(key, r.embedding);
    }
  }
  meta.rerankCount = rerankByChunk.size;
  meta.rerankCostMs = Date.now() - rerankStart;

  const results: VectorSearchResult[] = [];
  for (const hit of hits) {
    const doc = byId.get(hit.chunkId);
    if (!doc) continue;
    const exact = rerankByChunk.get(hit.chunkId);
    const sim =
      exact && exact.length === env.EMBEDDING_DIM
        ? cosineSim(queryVec, exact)
        : hit.sim;
    results.push({
      chunkId: doc._id,
      fileId: doc.fileId,
      idx: doc.idx,
      text: doc.text,
      sim,
    });
  }
  results.sort((a, b) => b.sim - a.sim);
  return { results, metadata: meta };
}

// ── Shadow store ─────────────────────────────────────────────
// Phase 4: primary answer is always returned unchanged. The shadow
// lookup runs with sampling, bounded concurrency, and a hard timeout,
// and never blocks the caller.

export interface ShadowStats {
  total: number;
  skippedDisabled: number;
  skippedSampleRate: number;
  skippedConcurrency: number;
  skippedUnsupportedFilter: number;
  ok: number;
  err: number;
  timeout: number;
  overlap6Sum: number;
  overlap6Count: number;
  rerankCostMsSum: number;
  rerankCountSum: number;
}

class ShadowVectorStore implements VectorStore {
  private readonly primary: VectorStore;
  private inFlight = 0;
  private readonly maxInFlight: number;
  private readonly sampleRate: number;
  private readonly shadowTimeoutMs: number;
  private readonly stats: ShadowStats = {
    total: 0,
    skippedDisabled: 0,
    skippedSampleRate: 0,
    skippedConcurrency: 0,
    skippedUnsupportedFilter: 0,
    ok: 0,
    err: 0,
    timeout: 0,
    overlap6Sum: 0,
    overlap6Count: 0,
    rerankCostMsSum: 0,
    rerankCountSum: 0,
  };

  constructor(primary: VectorStore) {
    this.primary = primary;
    this.maxInFlight = readIntEnv("TURBOVEC_SHADOW_MAX_INFLIGHT", 2, 1, 64);
    this.sampleRate = readFloatEnv("TURBOVEC_SHADOW_SAMPLE_RATE", 0.1, 0, 1);
    this.shadowTimeoutMs = readIntEnv(
      "TURBOVEC_SHADOW_TIMEOUT_MS",
      1500,
      100,
      60_000,
    );
  }

  getShadowStats(): ShadowStats {
    return { ...this.stats };
  }

  async search(
    queryVec: number[],
    filter: Record<string, unknown>,
    limit: number,
    signal?: AbortSignal,
  ): Promise<VectorSearchResult[]> {
    const primaryPromise = this.primary.search(queryVec, filter, limit, signal);
    void this.scheduleShadow(queryVec, filter, limit, signal, primaryPromise);
    return primaryPromise;
  }

  private async scheduleShadow(
    queryVec: number[],
    filter: Record<string, unknown>,
    limit: number,
    signal: AbortSignal | undefined,
    primaryPromise: Promise<VectorSearchResult[]>,
  ): Promise<void> {
    this.stats.total += 1;
    if (readTurboVecMode() === "off") {
      this.stats.skippedDisabled += 1;
      return;
    }
    if (signal?.aborted) return;
    if (this.sampleRate < 1 && Math.random() > this.sampleRate) {
      this.stats.skippedSampleRate += 1;
      return;
    }
    if (this.inFlight >= this.maxInFlight) {
      this.stats.skippedConcurrency += 1;
      return;
    }

    this.inFlight += 1;
    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => timeoutCtrl.abort(), this.shadowTimeoutMs);
    const combined = combineSignals(signal, timeoutCtrl.signal);
    const start = Date.now();

    try {
      // Await both for paired overlap@6; the caller already got primary.
      const [primaryResults, shadow] = await Promise.all([
        primaryPromise.catch(() => [] as VectorSearchResult[]),
        turboVecLookup(queryVec, filter, limit, combined),
      ]);
      if (!shadow.metadata.filterMapped) {
        this.stats.skippedUnsupportedFilter += 1;
        return;
      }
      if (combined?.aborted) {
        this.stats.timeout += 1;
        return;
      }
      if (shadow.metadata.error) {
        this.stats.err += 1;
        logger.warn(
          { metric: "rag.turbovec.shadow.err", err: shadow.metadata.error },
          "turbovec shadow error",
        );
        return;
      }
      this.stats.ok += 1;
      this.stats.rerankCostMsSum += shadow.metadata.rerankCostMs;
      this.stats.rerankCountSum += shadow.metadata.rerankCount;

      const k = Math.min(6, limit);
      const primaryTop = new Set(
        primaryResults.slice(0, k).map((r) => String(r.chunkId)),
      );
      const shadowTop = shadow.results.slice(0, k);
      const overlap = shadowTop.filter((r) =>
        primaryTop.has(String(r.chunkId)),
      ).length;
      this.stats.overlap6Sum += overlap;
      this.stats.overlap6Count += 1;

      logger.info(
        {
          metric: "rag.turbovec.shadow.v1",
          candidatesReturned: shadow.metadata.candidatesReturned,
          hydrated: shadow.metadata.hydrated,
          droppedByScope: shadow.metadata.droppedByScope,
          eligibleFiles: shadow.metadata.eligibleFiles,
          requestedFiles: shadow.metadata.requestedFiles,
          overlapAtK: overlap,
          k,
          rerankCount: shadow.metadata.rerankCount,
          rerankCostMs: shadow.metadata.rerankCostMs,
          latencyMs: Date.now() - start,
        },
        "turbovec shadow",
      );
    } catch (err) {
      if (combined?.aborted) {
        this.stats.timeout += 1;
      } else {
        this.stats.err += 1;
        logger.warn(
          { metric: "rag.turbovec.shadow.err", err },
          "turbovec shadow error",
        );
      }
    } finally {
      clearTimeout(timer);
      this.inFlight -= 1;
    }
  }
}

// ── Phase 5 — Primary TurboVec store ────────────────────────
//
// Activated by TURBOVEC_MODE=primary. Uses TurboVec for supported
// scope + complete snapshot; otherwise falls back exactly once to the
// base store (Mongo/Atlas). Aborts by the caller return [] and do NOT
// trigger fallback — the caller is gone, doing extra work is wrong.
//
// "Supported scope" means the caller's filter maps to sessionId +
// optional fileId/$in (as resolved by turboVecLookup). "Complete
// snapshot" means the sidecar claims at least as many files for this
// scope as the caller requested, and at least one file overall. When
// these do not hold, we fall back to the old store — the reader sees
// no stale or partial results.

class PrimaryTurboVecStore implements VectorStore {
  private readonly fallback: VectorStore;
  private readonly timeoutMs: number;

  constructor(fallback: VectorStore) {
    this.fallback = fallback;
    this.timeoutMs = readIntEnv(
      "TURBOVEC_PRIMARY_TIMEOUT_MS",
      250,
      50,
      5000,
    );
  }

  async search(
    queryVec: number[],
    filter: Record<string, unknown>,
    limit: number,
    signal?: AbortSignal,
  ): Promise<VectorSearchResult[]> {
    // Caller aborted before we start → return empty; no fallback.
    if (signal?.aborted) return [];

    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => timeoutCtrl.abort(), this.timeoutMs);
    const combined = combineSignals(signal, timeoutCtrl.signal);

    let outcome: TurboVecLookupOutcome | null = null;
    let lookupError = false;
    try {
      outcome = await turboVecLookup(queryVec, filter, limit, combined);
    } catch {
      lookupError = true;
    } finally {
      clearTimeout(timer);
    }

    // Caller aborted while TurboVec was running → stop; no fallback.
    if (signal?.aborted) return [];

    const meta = outcome?.metadata;
    const snapshotComplete =
      meta !== undefined &&
      meta.filterMapped &&
      meta.eligibleFiles > 0 &&
      (meta.requestedFiles === 0 || meta.eligibleFiles >= meta.requestedFiles);

    const usePrimary =
      !lookupError &&
      outcome !== null &&
      meta !== undefined &&
      meta.filterMapped &&
      meta.error === null &&
      !meta.timedOut &&
      snapshotComplete;

    if (usePrimary) {
      logger.info(
        {
          metric: "rag.turbovec.primary.ok",
          candidatesReturned: outcome!.metadata.candidatesReturned,
          hydrated: outcome!.metadata.hydrated,
          droppedByScope: outcome!.metadata.droppedByScope,
          eligibleFiles: outcome!.metadata.eligibleFiles,
          requestedFiles: outcome!.metadata.requestedFiles,
          rerankCount: outcome!.metadata.rerankCount,
          rerankCostMs: outcome!.metadata.rerankCostMs,
          returned: outcome!.results.length,
        },
        "turbovec primary",
      );
      return outcome!.results;
    }

    // Fall back EXACTLY ONCE. `this.fallback` is the base store (Mongo
    // or Atlas); Atlas may have its own internal readiness fallback to
    // Mongo, which is Atlas's contract, not ours. From this wrapper's
    // perspective there is one call per invocation — no recursion, no
    // chained retries.
    logger.info(
      {
        metric: "rag.turbovec.primary.fallback",
        reason: lookupError
          ? "lookup_error"
          : meta === undefined
            ? "no_metadata"
            : !meta.filterMapped
              ? `filter_unmapped_${meta.rejectReason}`
              : meta.error !== null
                ? "sidecar_error"
                : meta.timedOut
                  ? "timeout"
                  : !snapshotComplete
                    ? "snapshot_incomplete"
                    : "empty",
        eligibleFiles: meta?.eligibleFiles ?? 0,
        requestedFiles: meta?.requestedFiles ?? 0,
      },
      "turbovec primary → fallback",
    );
    return this.fallback.search(queryVec, filter, limit, signal);
  }
}

let instance: VectorStore | null = null;
let shadowInstance: ShadowVectorStore | null = null;
let primaryInstance: PrimaryTurboVecStore | null = null;

export function getVectorStore(): VectorStore {
  if (!instance) {
    const base =
      env.RAG_VECTOR_STORE === "atlas"
        ? new AtlasVectorStore()
        : new MongoVectorStore();
    const mode = readTurboVecMode();
    if (mode === "shadow") {
      shadowInstance = new ShadowVectorStore(base);
      instance = shadowInstance;
    } else if (mode === "primary") {
      // Phase 5 — turboVecLookup is used directly; shadow sampling is
      // off in primary mode (measurement happens before promotion, in
      // shadow). getShadowStats() returns null in this mode.
      primaryInstance = new PrimaryTurboVecStore(base);
      instance = primaryInstance;
    } else {
      instance = base;
    }
  }
  return instance;
}

/** Shadow metrics for callers that want to scrape them (e.g. eval). */
export function getShadowStats(): ShadowStats | null {
  return shadowInstance ? shadowInstance.getShadowStats() : null;
}

/** Test hook — reset singleton so a new env value is honored. */
export function __resetVectorStoreForTests(): void {
  instance = null;
  shadowInstance = null;
  primaryInstance = null;
}
