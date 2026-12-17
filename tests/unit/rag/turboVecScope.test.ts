// tests/unit/rag/turboVecScope.test.ts
//
// Phase 4 — shadow + turboVecLookup scope tests. No DB, no sidecar.
// Client and models are stubbed at the module/class boundary.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Types } from "mongoose";
import { env } from "../../../src/config/env.js";
import { ChunkModel } from "../../../src/models/Chunk.js";
import { ChunkVectorModel } from "../../../src/models/ChunkVector.js";
import {
  TurboVecClient,
  __resetTurboVecClientForTests,
} from "../../../src/services/rag/turboVecClient.js";
import {
  __resetVectorStoreForTests,
  getVectorStore,
  turboVecLookup,
} from "../../../src/services/rag/vectorStore.js";

const SESSION_A = "aaaaaaaaaaaaaaaaaaaaaaaa";
const SESSION_B = "bbbbbbbbbbbbbbbbbbbbbbbb";
const FILE_A1 = "a1111111111111111111111a";
const FILE_A2 = "a2222222222222222222222a";
const FILE_B1 = "b1111111111111111111111b";
const CHUNK_A1 = "c1111111111111111111111c";
const CHUNK_A2 = "c2222222222222222222222c";
const CHUNK_B1 = "d1111111111111111111111d";

const DIM = env.EMBEDDING_DIM;

function unitVec(): number[] {
  const v = new Array(DIM).fill(0);
  v[0] = 1;
  return v;
}

function halfVec(): number[] {
  const v = new Array(DIM).fill(0);
  v[0] = 0.6;
  v[1] = 0.8;
  return v;
}

function doc(id: string, fileId: string, idx: number, text: string) {
  return {
    _id: new Types.ObjectId(id),
    fileId: new Types.ObjectId(fileId),
    idx,
    text,
  };
}

function chainLean<T>(rows: T[]) {
  return {
    select: () => ({
      lean: async () => rows,
    }),
    lean: async () => rows,
  } as never;
}

const originalStore = env.RAG_VECTOR_STORE;
const originalEnv = {
  TURBOVEC_MODE: process.env.TURBOVEC_MODE,
  TURBOVEC_SOCKET_PATH: process.env.TURBOVEC_SOCKET_PATH,
  TURBOVEC_SHADOW_TIMEOUT_MS: process.env.TURBOVEC_SHADOW_TIMEOUT_MS,
};

beforeEach(() => {
  // The shadow latency fixture uses Mongo queries as its primary store.
  env.RAG_VECTOR_STORE = "mongo";
  process.env.TURBOVEC_MODE = "shadow";
  process.env.TURBOVEC_SOCKET_PATH = "/fake/turbovec.sock";
  process.env.TURBOVEC_SHADOW_TIMEOUT_MS = "200";
  __resetTurboVecClientForTests();
  __resetVectorStoreForTests();
});

afterEach(() => {
  env.RAG_VECTOR_STORE = originalStore;
  const restore = (key: keyof typeof originalEnv) => {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  };
  restore("TURBOVEC_MODE");
  restore("TURBOVEC_SOCKET_PATH");
  restore("TURBOVEC_SHADOW_TIMEOUT_MS");
  __resetTurboVecClientForTests();
  __resetVectorStoreForTests();
});

describe("Phase 4 — turboVecLookup scope", () => {
  test("zero cross-scope: hits from another session are dropped at hydration", async () => {
    spyOn(TurboVecClient.prototype, "isEnabled").mockReturnValue(true);
    spyOn(TurboVecClient.prototype, "listFiles").mockResolvedValue([
      { fileId: FILE_A1, count: 1, dim: DIM },
    ]);
    spyOn(TurboVecClient.prototype, "search").mockResolvedValue([
      { chunkId: CHUNK_B1, fileId: FILE_B1, idx: 0, sim: 0.9 },
    ]);
    // Hydration with filter {sessionId: A} must return nothing for CHUNK_B1.
    const chunkFindSpy = spyOn(ChunkModel, "find").mockImplementation(() =>
      chainLean([]),
    );
    const vecFindSpy = spyOn(ChunkVectorModel, "find").mockImplementation(() =>
      chainLean([]),
    );

    const outcome = await turboVecLookup(
      unitVec(),
      { sessionId: SESSION_A },
      6,
    );

    expect(outcome.results).toHaveLength(0);
    expect(outcome.metadata.filterMapped).toBe(true);
    expect(outcome.metadata.droppedByScope).toBe(1);
    chunkFindSpy.mockRestore();
    vecFindSpy.mockRestore();
  });

  test("file filter: requested file is intersected with eligible set", async () => {
    const searchSpy = spyOn(
      TurboVecClient.prototype,
      "search",
    ).mockResolvedValue([]);
    spyOn(TurboVecClient.prototype, "isEnabled").mockReturnValue(true);
    spyOn(TurboVecClient.prototype, "listFiles").mockResolvedValue([
      { fileId: FILE_A1, count: 1, dim: DIM },
      { fileId: FILE_A2, count: 1, dim: DIM },
    ]);

    await turboVecLookup(
      unitVec(),
      { sessionId: SESSION_A, fileId: FILE_A1 },
      6,
    );

    expect(searchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ fileIds: [FILE_A1] }),
    );
    searchSpy.mockRestore();
  });

  test("unsupported filter ($or) is rejected before calling TurboVec", async () => {
    const searchSpy = spyOn(
      TurboVecClient.prototype,
      "search",
    ).mockResolvedValue([]);
    spyOn(TurboVecClient.prototype, "isEnabled").mockReturnValue(true);

    const outcome = await turboVecLookup(
      unitVec(),
      { $or: [{ sessionId: SESSION_A }, { sessionId: SESSION_B }] },
      6,
    );

    expect(outcome.metadata.filterMapped).toBe(false);
    expect(outcome.metadata.rejectReason).toContain("unsupported_filter_key");
    expect(outcome.results).toHaveLength(0);
    expect(searchSpy).not.toHaveBeenCalled();
    searchSpy.mockRestore();
  });

  test("cancellation: aborted signal returns [] with timedOut=true", async () => {
    spyOn(TurboVecClient.prototype, "isEnabled").mockReturnValue(true);
    const ctrl = new AbortController();
    ctrl.abort();

    const outcome = await turboVecLookup(
      unitVec(),
      { sessionId: SESSION_A },
      6,
      ctrl.signal,
    );

    expect(outcome.results).toHaveLength(0);
    expect(outcome.metadata.timedOut).toBe(true);
  });

  test("sidecar down: listFiles throws → empty result with error metadata", async () => {
    spyOn(TurboVecClient.prototype, "isEnabled").mockReturnValue(true);
    spyOn(TurboVecClient.prototype, "listFiles").mockRejectedValue(
      new Error("ENOENT socket"),
    );

    const outcome = await turboVecLookup(
      unitVec(),
      { sessionId: SESSION_A },
      6,
    );

    expect(outcome.results).toHaveLength(0);
    expect(outcome.metadata.filterMapped).toBe(true);
    expect(outcome.metadata.error).toContain("ENOENT");
  });

  test("happy path: exact-cosine rerank reorders by sim", async () => {
    spyOn(TurboVecClient.prototype, "isEnabled").mockReturnValue(true);
    spyOn(TurboVecClient.prototype, "listFiles").mockResolvedValue([
      { fileId: FILE_A1, count: 2, dim: DIM },
    ]);
    spyOn(TurboVecClient.prototype, "search").mockResolvedValue([
      // Approximate scores are intentionally unordered (A1 lower than A2);
      // rerank must fix that.
      { chunkId: CHUNK_A1, fileId: FILE_A1, idx: 0, sim: 0.7 },
      { chunkId: CHUNK_A2, fileId: FILE_A1, idx: 1, sim: 0.9 },
    ]);

    const hydration = [
      doc(CHUNK_A1, FILE_A1, 0, "first"),
      doc(CHUNK_A2, FILE_A1, 1, "second"),
    ];
    spyOn(ChunkModel, "find").mockImplementation((query: unknown) => {
      const q = query as { _id?: { $in?: unknown[] } };
      if (q._id && q._id.$in) return chainLean(hydration);
      return chainLean([]);
    });
    spyOn(ChunkVectorModel, "find").mockImplementation(() =>
      chainLean([
        { chunkId: new Types.ObjectId(CHUNK_A1), embedding: unitVec() },
        { chunkId: new Types.ObjectId(CHUNK_A2), embedding: halfVec() },
      ]),
    );

    const outcome = await turboVecLookup(
      unitVec(),
      { sessionId: SESSION_A },
      6,
    );

    expect(outcome.results).toHaveLength(2);
    // A1 is exactly aligned with the query → should be first after rerank.
    expect(String(outcome.results[0].chunkId)).toBe(CHUNK_A1);
    expect(outcome.results[0].sim).toBeCloseTo(1.0, 5);
    expect(outcome.metadata.rerankCount).toBe(2);
    expect(outcome.metadata.rerankCostMs).toBeGreaterThanOrEqual(0);
  });

  test("contract preservation: result rows have chunkId/fileId/idx/text/sim", async () => {
    spyOn(TurboVecClient.prototype, "isEnabled").mockReturnValue(true);
    spyOn(TurboVecClient.prototype, "listFiles").mockResolvedValue([
      { fileId: FILE_A1, count: 1, dim: DIM },
    ]);
    spyOn(TurboVecClient.prototype, "search").mockResolvedValue([
      { chunkId: CHUNK_A1, fileId: FILE_A1, idx: 0, sim: 0.5 },
    ]);
    spyOn(ChunkModel, "find").mockImplementation((query: unknown) => {
      const q = query as { _id?: { $in?: unknown[] } };
      if (q._id && q._id.$in)
        return chainLean([doc(CHUNK_A1, FILE_A1, 0, "x")]);
      return chainLean([]);
    });
    spyOn(ChunkVectorModel, "find").mockImplementation(() =>
      chainLean([
        { chunkId: new Types.ObjectId(CHUNK_A1), embedding: unitVec() },
      ]),
    );

    const outcome = await turboVecLookup(
      unitVec(),
      { sessionId: SESSION_A },
      6,
    );

    expect(outcome.results).toHaveLength(1);
    const r = outcome.results[0];
    expect(String(r.chunkId)).toBe(CHUNK_A1);
    expect(String(r.fileId)).toBe(FILE_A1);
    expect(r.idx).toBe(0);
    expect(typeof r.text).toBe("string");
    expect(typeof r.sim).toBe("number");
  });
});

describe("Phase 4 — shadow does not break primary", () => {
  test("getVectorStore() wraps with shadow in shadow mode", () => {
    const store = getVectorStore();
    expect(typeof (store as { getShadowStats?: unknown }).getShadowStats).toBe(
      "function",
    );
  });

  test("primary answer returned even when shadow hangs", async () => {
    spyOn(TurboVecClient.prototype, "isEnabled").mockReturnValue(true);
    // Shadow will time out (TURBOVEC_SHADOW_TIMEOUT_MS=200 in beforeEach).
    spyOn(TurboVecClient.prototype, "listFiles").mockImplementation(
      () => new Promise(() => {}),
    );

    const vectorCandidates = [
      {
        chunkId: new Types.ObjectId(CHUNK_A1),
        fileId: new Types.ObjectId(FILE_A1),
        idx: 0,
        embedding: unitVec(),
      },
    ];
    spyOn(ChunkVectorModel, "find").mockImplementation(
      () =>
        ({
          select: () => ({
            sort: () => ({
              limit: () => ({
                lean: async () => vectorCandidates,
              }),
            }),
          }),
        }) as never,
    );
    spyOn(ChunkModel, "find").mockImplementation((query: unknown) => {
      const q = query as { _id?: { $in?: unknown[] } };
      if (q._id && q._id.$in) {
        return {
          select: () => ({
            lean: async () => [doc(CHUNK_A1, FILE_A1, 0, "primary")],
          }),
        } as never;
      }
      return {
        select: () => ({
          sort: () => ({
            limit: () => ({
              lean: async () => [],
            }),
          }),
        }),
      } as never;
    });

    const store = getVectorStore();
    const t0 = performance.now();
    const result = await store.search(unitVec(), { sessionId: SESSION_A }, 6);
    const elapsed = performance.now() - t0;

    expect(result).toHaveLength(1);
    expect(result[0].text).toBe("primary");
    // Should be far below the shadow timeout, proving the shadow does not
    // block the caller.
    expect(elapsed).toBeLessThan(150);
  });

  test("off mode: getVectorStore() returns base store (no shadow)", () => {
    process.env.TURBOVEC_MODE = "off";
    __resetVectorStoreForTests();
    const store = getVectorStore();
    expect(typeof (store as { getShadowStats?: unknown }).getShadowStats).toBe(
      "undefined",
    );
  });
});
