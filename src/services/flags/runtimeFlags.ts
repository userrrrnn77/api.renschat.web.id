// backend/src/services/flags/runtimeFlags.ts
import { RuntimeFlagModel } from "../../models/RuntimeFlag.js";
import { logger } from "../../config/logger.js";

interface CachedFlag {
  value: unknown;
  expiresAt: number;
}

const cache = new Map<string, CachedFlag>();
const TTL_MS = 30_000;

/**
 * Baca flag runtime. `undefined` berarti tidak diset (pakai default
 * env). Error DB di-swallow dengan log; caller jatuh ke env default.
 */
export async function getFlag<T = unknown>(
  key: string,
): Promise<T | undefined> {
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value as T | undefined;
  }
  try {
    const doc = await RuntimeFlagModel.findOne({ key }).lean();
    const value = doc?.value;
    cache.set(key, { value, expiresAt: Date.now() + TTL_MS });
    return value as T | undefined;
  } catch (err) {
    logger.warn(
      {
        key,
        errName: err instanceof Error ? err.name : "unknown",
        errMessage: err instanceof Error ? err.message.slice(0, 200) : "",
      },
      "runtime flag read failed; falling back to env",
    );
    return undefined;
  }
}

export function invalidateFlag(key: string): void {
  cache.delete(key);
}

export async function setFlag(
  key: string,
  value: unknown,
  updatedBy: string,
): Promise<void> {
  await RuntimeFlagModel.findOneAndUpdate(
    { key },
    { $set: { value, updatedAt: new Date(), updatedBy } },
    { upsert: true },
  );
  invalidateFlag(key);
}
