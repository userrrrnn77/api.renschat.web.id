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

const EMBEDDING_SCAN_LIMIT = 2000;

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
    const textDocs =
      ids.length > 0
        ? ((await ChunkModel.find({ _id: { $in: ids } })
            .select({ _id: 1, fileId: 1, idx: 1, text: 1 })
            .lean()) as unknown as RawTextChunk[])
        : [];
    const textById = new Map(textDocs.map((d) => [String(d._id), d]));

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
        embeddingModel: env.EMBEDDING_MODEL,
        dimension: env.EMBEDDING_DIM,
      },
      "vector search",
    );

    return results;
  }
}

let instance: VectorStore | null = null;

export function getVectorStore(): VectorStore {
  if (!instance) instance = new MongoVectorStore();
  return instance;
}
