import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { isRedisReady, redisClient } from "../../config/redis.js";
import {
  EmbeddingResolver,
  type EmbeddingCacheStore,
  buildEmbeddingCacheKey,
  EMBEDDING_PREPROCESS_VERSION,
} from "./embeddingDedup.js";

export { buildEmbeddingCacheKey, EMBEDDING_PREPROCESS_VERSION };

const DEFAULT_TTL_SEC = 86_400;

function readTtlSec(): number {
  const raw = process.env.EMBEDDING_CACHE_TTL_SEC;
  const n = raw !== undefined ? Number(raw) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_TTL_SEC;
}

class RedisEmbeddingStore implements EmbeddingCacheStore {
  async getMany(keys: string[]): Promise<Map<string, number[]>> {
    const out = new Map<string, number[]>();
    if (keys.length === 0 || !isRedisReady()) return out;
    try {
      const values = await redisClient.mget(keys);
      for (let i = 0; i < keys.length; i += 1) {
        const raw = values[i];
        if (!raw) continue;
        try {
          const parsed: unknown = JSON.parse(raw);
          if (
            Array.isArray(parsed) &&
            parsed.length === env.EMBEDDING_DIM &&
            parsed.every((n) => typeof n === "number" && Number.isFinite(n))
          ) {
            out.set(keys[i] as string, parsed as number[]);
          }
        } catch {
          // Ignore corrupt cache entry.
        }
      }
      return out;
    } catch (err) {
      logger.debug({ err }, "embedding cache get failed; treating as miss");
      return out;
    }
  }

  async setMany(
    entries: Array<{ key: string; vector: number[] }>,
  ): Promise<void> {
    if (entries.length === 0 || !isRedisReady()) return;
    const ttl = readTtlSec();
    try {
      const pipeline = redisClient.pipeline();
      for (const entry of entries) {
        pipeline.set(entry.key, JSON.stringify(entry.vector), "EX", ttl);
      }
      await pipeline.exec();
    } catch (err) {
      logger.debug({ err }, "embedding cache set failed");
    }
  }
}

export const embeddingResolver = new EmbeddingResolver(
  new RedisEmbeddingStore(),
);

export function resetEmbeddingCacheForTests(): void {
  embeddingResolver.reset();
}
