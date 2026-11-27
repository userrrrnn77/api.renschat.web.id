import { pinEnv } from "./pinEnv.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  classifyPromptComplexity,
  decideRetrieval,
} from "../../src/services/rag/promptComplexity.js";
import { rankChunks, recallAtK } from "./lexicalRanker.js";
import {
  COMPLEXITY_CASES,
  RAG_BASELINE,
  RAG_CHUNKS,
  RAG_QUERIES,
} from "./fixtures/ragCorpus.js";

describe("eval: klasifikasi kompleksitas prompt", () => {
  for (const cc of COMPLEXITY_CASES) {
    test(`[rag-complexity] ${cc.id}`, () => {
      const r = classifyPromptComplexity({ text: cc.text, attachmentIds: [] });
      expect(r.category).toBe(cc.expect);
    });
  }
});

describe("eval: keputusan retrieval", () => {
  const ready = [{ _id: "f1", status: "ready" }];

  test("disabled: tanpa retrieval dan embedding", () => {
    expect(
      decideRetrieval({
        complexity: "complex",
        files: ready,
        attachmentIds: [],
        enabled: false,
      }),
    ).toEqual({ needsRetrieval: false, needsEmbedding: false });
  });

  test("tanpa file: tanpa retrieval", () => {
    expect(
      decideRetrieval({
        complexity: "complex",
        files: [],
        attachmentIds: [],
        enabled: true,
      }),
    ).toEqual({ needsRetrieval: false, needsEmbedding: false });
  });

  test("file belum ready: tanpa retrieval", () => {
    expect(
      decideRetrieval({
        complexity: "complex",
        files: [{ _id: "f1", status: "processing" }],
        attachmentIds: [],
        enabled: true,
      }),
    ).toEqual({ needsRetrieval: false, needsEmbedding: false });
  });

  test("simple: tanpa retrieval", () => {
    expect(
      decideRetrieval({
        complexity: "simple",
        files: ready,
        attachmentIds: [],
        enabled: true,
      }),
    ).toEqual({ needsRetrieval: false, needsEmbedding: false });
  });

  test("medium: retrieval teks tanpa embedding", () => {
    expect(
      decideRetrieval({
        complexity: "medium",
        files: ready,
        attachmentIds: [],
        enabled: true,
      }),
    ).toEqual({ needsRetrieval: true, needsEmbedding: false });
  });

  test("complex: retrieval dengan embedding", () => {
    expect(
      decideRetrieval({
        complexity: "complex",
        files: ready,
        attachmentIds: [],
        enabled: true,
      }),
    ).toEqual({ needsRetrieval: true, needsEmbedding: true });
  });
});

describe("eval: recall@k fixture RAG", () => {
  let restore: () => void = () => {};
  const rows: string[] = [];
  let sum1 = 0;
  let sum3 = 0;

  beforeAll(() => {
    restore = pinEnv();
  });

  afterAll(() => {
    restore();
    const n = RAG_QUERIES.length;
    rows.push(
      `mean recall@1=${(sum1 / n).toFixed(3)} recall@3=${(sum3 / n).toFixed(3)}`,
    );
    console.log(`[rag] ${n} query\n${rows.join("\n")}`);
  });

  for (const q of RAG_QUERIES) {
    test(`[rag-recall] ${q.id}`, () => {
      const ranked = rankChunks(q.query, RAG_CHUNKS);
      const r1 = recallAtK(ranked, q.relevant, 1);
      const r3 = recallAtK(ranked, q.relevant, 3);
      sum1 += r1;
      sum3 += r3;
      rows.push(
        `${q.id} top3=${ranked.slice(0, 3).join(",")} recall@1=${r1} recall@3=${r3}`,
      );
      expect(r3).toBe(1);
    });
  }

  test("rata-rata recall tidak di bawah baseline", () => {
    let m1 = 0;
    let m3 = 0;
    for (const q of RAG_QUERIES) {
      const ranked = rankChunks(q.query, RAG_CHUNKS);
      m1 += recallAtK(ranked, q.relevant, 1);
      m3 += recallAtK(ranked, q.relevant, 3);
    }
    expect(m3 / RAG_QUERIES.length).toBeGreaterThanOrEqual(
      RAG_BASELINE.recallAt3Min,
    );
    expect(m1 / RAG_QUERIES.length).toBeGreaterThanOrEqual(
      RAG_BASELINE.recallAt1Min,
    );
  });

  test("setiap id relevan ada di korpus", () => {
    const ids = new Set(RAG_CHUNKS.map((c) => c.id));
    for (const q of RAG_QUERIES) {
      for (const id of q.relevant) expect(ids.has(id)).toBe(true);
    }
  });
});
