// src/services/rag/vectorStore.ts
import type { Types } from "mongoose";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { ChunkModel } from "../../models/Chunk.js";
import { ChunkVectorModel } from "../../models/ChunkVector.js";
import {
  estimateVectorBytes,
  scoreVectorCandidates,
  type ScoredVector,
} from "./vectorMath.js";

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

let instance: VectorStore | null = null;

export function getVectorStore(): VectorStore {
  if (!instance) {
    instance =
      env.RAG_VECTOR_STORE === "atlas"
        ? new AtlasVectorStore()
        : new MongoVectorStore();
  }
  return instance;
}

/** Test hook — reset singleton so a new env value is honored. */
export function __resetVectorStoreForTests(): void {
  instance = null;
}
