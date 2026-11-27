import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { isRedisReady, redisClient } from "../../config/redis.js";
import type { Block } from "../blocks/schemas.js";
import type { Usage } from "../llm/nvidiaClient.js";
import type { SourcePayload } from "../rag/types.js";
import type { QueryStructure } from "./semanticStructure.js";

export interface SemanticCacheEntry {
  id: string;
  userId: string;
  provider: string;
  model: string;
  reasoning: string;
  maxTokens: number;
  personalityFingerprint: string;
  toolsFingerprint: string;
  generationMode: string;
  guardKey: string;
  prompt: string;
  structure: QueryStructure;
  embedding: number[];
  answer: {
    blocks: Block[];
    usage?: Usage;
    sources?: SourcePayload[];
  };
  createdAt: number;
  hits: number;
}

export interface SemanticStore {
  getRecentIds(
    userId: string,
    provider: string,
    model: string,
    limit: number,
  ): Promise<string[]>;
  getEntries(ids: string[]): Promise<SemanticCacheEntry[]>;
  putEntry(entry: SemanticCacheEntry, ttlSec: number): Promise<void>;
  addToIndex(
    userId: string,
    provider: string,
    model: string,
    id: string,
    score: number,
  ): Promise<void>;
  trimIndex(
    userId: string,
    provider: string,
    model: string,
    keep: number,
  ): Promise<void>;
  incrementHits(id: string): Promise<void>;
}

const ENTRY_PREFIX = "sem_cache:entry:";
const INDEX_PREFIX = "sem_cache:idx";

function indexKey(userId: string, provider: string, model: string): string {
  return `${INDEX_PREFIX}:${userId}:${provider}:${model}`;
}

function encodeEmbedding(v: number[]): string {
  const buf = Buffer.alloc(v.length * 4);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i < v.length; i += 1) {
    view.setFloat32(i * 4, v[i] as number, true);
  }
  return buf.toString("base64");
}

function decodeEmbedding(b64: string, expectedDim: number): number[] | null {
  try {
    const buf = Buffer.from(b64, "base64");
    if (buf.byteLength !== expectedDim * 4) return null;
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const out: number[] = new Array(expectedDim);
    for (let i = 0; i < expectedDim; i += 1) {
      out[i] = view.getFloat32(i * 4, true);
    }
    return out;
  } catch {
    return null;
  }
}

interface EncodedEntry extends Omit<SemanticCacheEntry, "embedding"> {
  embeddingB64: string;
}

class RedisSemanticStore implements SemanticStore {
  async getRecentIds(
    userId: string,
    provider: string,
    model: string,
    limit: number,
  ): Promise<string[]> {
    if (!isRedisReady()) return [];
    try {
      return await redisClient.zrevrange(
        indexKey(userId, provider, model),
        0,
        Math.max(0, limit - 1),
      );
    } catch (err) {
      logger.debug({ err }, "semantic cache: index read failed");
      return [];
    }
  }

  async getEntries(ids: string[]): Promise<SemanticCacheEntry[]> {
    if (ids.length === 0 || !isRedisReady()) return [];
    try {
      const keys = ids.map((id) => `${ENTRY_PREFIX}${id}`);
      const raws = await redisClient.mget(keys);
      const out: SemanticCacheEntry[] = [];
      for (const raw of raws) {
        if (!raw) continue;
        try {
          const parsed = JSON.parse(raw) as EncodedEntry;
          if (!parsed || typeof parsed.embeddingB64 !== "string") continue;
          const embedding = decodeEmbedding(
            parsed.embeddingB64,
            env.EMBEDDING_DIM,
          );
          if (!embedding) continue;
          const { embeddingB64: _ignored, ...rest } = parsed;
          out.push({ ...rest, embedding });
        } catch {
          // Ignore corrupt entries.
        }
      }
      return out;
    } catch (err) {
      logger.debug({ err }, "semantic cache: entry read failed");
      return [];
    }
  }

  async putEntry(entry: SemanticCacheEntry, ttlSec: number): Promise<void> {
    if (!isRedisReady()) return;
    try {
      const { embedding, ...rest } = entry;
      const encoded: EncodedEntry = {
        ...rest,
        embeddingB64: encodeEmbedding(embedding),
      };
      await redisClient.set(
        `${ENTRY_PREFIX}${entry.id}`,
        JSON.stringify(encoded),
        "EX",
        ttlSec,
      );
    } catch (err) {
      logger.debug({ err }, "semantic cache: put failed");
    }
  }

  async addToIndex(
    userId: string,
    provider: string,
    model: string,
    id: string,
    score: number,
  ): Promise<void> {
    if (!isRedisReady()) return;
    try {
      await redisClient.zadd(indexKey(userId, provider, model), score, id);
    } catch (err) {
      logger.debug({ err }, "semantic cache: index add failed");
    }
  }

  async trimIndex(
    userId: string,
    provider: string,
    model: string,
    keep: number,
  ): Promise<void> {
    if (!isRedisReady()) return;
    try {
      const key = indexKey(userId, provider, model);
      const total = await redisClient.zcard(key);
      if (total > keep) {
        await redisClient.zremrangebyrank(key, 0, total - keep - 1);
      }
    } catch (err) {
      logger.debug({ err }, "semantic cache: trim failed");
    }
  }

  async incrementHits(id: string): Promise<void> {
    if (!isRedisReady()) return;
    try {
      const key = `${ENTRY_PREFIX}${id}`;
      const raw = await redisClient.get(key);
      if (!raw) return;
      const parsed = JSON.parse(raw) as EncodedEntry;
      parsed.hits = (parsed.hits ?? 0) + 1;
      const ttl = await redisClient.ttl(key);
      if (ttl > 0) {
        await redisClient.set(key, JSON.stringify(parsed), "EX", ttl);
      }
    } catch (err) {
      logger.debug({ err }, "semantic cache: hit increment failed");
    }
  }
}

export function createDefaultSemanticStore(): SemanticStore {
  return new RedisSemanticStore();
}
