import { createHash } from "node:crypto";

export const EMBEDDING_PREPROCESS_VERSION = "v1";

export interface EmbeddingCacheKeyParams {
  text: string;
  inputType: string;
  model: string;
  dim: number;
  preprocessingVersion?: string;
}

export function buildEmbeddingCacheKey(
  params: EmbeddingCacheKeyParams,
): string {
  const version = params.preprocessingVersion ?? EMBEDDING_PREPROCESS_VERSION;
  const digest = createHash("sha256").update(params.text).digest("hex");
  return `emb:${version}:${params.model}:${params.dim}:${params.inputType}:${digest}`;
}

export interface EmbeddingCacheStore {
  getMany(keys: string[]): Promise<Map<string, number[]>>;
  setMany(entries: Array<{ key: string; vector: number[] }>): Promise<void>;
}

export class EmbeddingResolver {
  private readonly inflight = new Map<string, Promise<number[]>>();

  constructor(private readonly store: EmbeddingCacheStore) {}

  async resolve(
    keys: string[],
    texts: string[],
    embedMissing: (missingTexts: string[]) => Promise<number[][]>,
  ): Promise<number[][]> {
    if (keys.length !== texts.length) {
      throw new Error(
        `embedding resolve key/text length mismatch: ${keys.length} vs ${texts.length}`,
      );
    }

    const n = keys.length;
    const keyToIndices = new Map<string, number[]>();
    const keyToText = new Map<string, string>();

    for (let i = 0; i < n; i += 1) {
      const key = keys[i] as string;
      const existing = keyToIndices.get(key);
      if (existing) existing.push(i);
      else keyToIndices.set(key, [i]);
      if (!keyToText.has(key)) keyToText.set(key, texts[i] as string);
    }

    const pending = new Map<string, Promise<number[]>>();
    const needCache: string[] = [];

    for (const key of keyToIndices.keys()) {
      const existing = this.inflight.get(key);
      if (existing) pending.set(key, existing);
      else needCache.push(key);
    }

    if (needCache.length > 0) {
      let cached = new Map<string, number[]>();
      try {
        cached = await this.store.getMany(needCache);
      } catch {
        cached = new Map();
      }
      for (const key of needCache) {
        const hit = cached.get(key);
        if (hit) pending.set(key, Promise.resolve(hit));
      }
    }

    const missingKeys: string[] = [];
    for (const key of needCache) {
      if (pending.has(key)) continue;
      const existing = this.inflight.get(key);
      if (existing) {
        pending.set(key, existing);
      } else {
        missingKeys.push(key);
      }
    }

    if (missingKeys.length > 0) {
      const missingTexts = missingKeys.map(
        (key) => keyToText.get(key) as string,
      );
      let providerPromise: Promise<number[][]>;
      try {
        providerPromise = embedMissing(missingTexts);
      } catch (err) {
        throw err;
      }

      for (let j = 0; j < missingKeys.length; j += 1) {
        const key = missingKeys[j] as string;
        const p = providerPromise.then((vecs) => {
          const vector = vecs[j];
          if (!vector) {
            throw new Error(`embedding provider missing vector at index ${j}`);
          }
          return vector;
        });
        this.inflight.set(key, p);
        pending.set(key, p);
      }

      void providerPromise
        .then(
          async (vecs) => {
            const entries = missingKeys
              .map((key, j) => ({ key, vector: vecs[j] }))
              .filter(
                (entry): entry is { key: string; vector: number[] } =>
                  entry.vector !== undefined,
              );
            try {
              await this.store.setMany(entries);
            } catch {
              // Cache write failure must not fail the embedding request.
            } finally {
              for (const key of missingKeys) this.inflight.delete(key);
            }
          },
          () => {
            for (const key of missingKeys) this.inflight.delete(key);
          },
        )
        .catch(() => {});
    }

    const resolved = await Promise.all(
      [...pending.entries()].map(async ([key, promise]) => {
        const vector = await promise;
        return [key, vector] as const;
      }),
    );
    const byKey = new Map<string, number[]>(resolved);

    const out: number[][] = [];
    for (let i = 0; i < n; i += 1) {
      const key = keys[i] as string;
      const vector = byKey.get(key);
      if (!vector) {
        throw new Error(`embedding missing for key at index ${i}`);
      }
      out.push(vector);
    }
    return out;
  }

  reset(): void {
    this.inflight.clear();
  }
}
