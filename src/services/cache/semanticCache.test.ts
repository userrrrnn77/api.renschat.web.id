import { describe, expect, it } from "bun:test";
import { env } from "../../config/env.js";
import {
  isSemanticEligible,
  lookupSemantic,
  storeSemantic,
  type SemanticLookupInput,
  type SemanticStoreInput,
} from "./semanticCache.js";
import type { SemanticCacheEntry, SemanticStore } from "./semanticStore.js";

const DIM = 4;

class FakeSemanticStore implements SemanticStore {
  entries = new Map<string, SemanticCacheEntry>();
  index = new Map<string, Array<{ id: string; score: number }>>();

  private key(userId: string, provider: string, model: string): string {
    return `${userId}|${provider}|${model}`;
  }

  async getRecentIds(
    userId: string,
    provider: string,
    model: string,
    limit: number,
  ): Promise<string[]> {
    const list = this.index.get(this.key(userId, provider, model)) ?? [];
    return [...list]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((e) => e.id);
  }

  async getEntries(ids: string[]): Promise<SemanticCacheEntry[]> {
    const out: SemanticCacheEntry[] = [];
    for (const id of ids) {
      const e = this.entries.get(id);
      if (e) out.push(JSON.parse(JSON.stringify(e)) as SemanticCacheEntry);
    }
    return out;
  }

  async putEntry(entry: SemanticCacheEntry, _ttlSec: number): Promise<void> {
    this.entries.set(
      entry.id,
      JSON.parse(JSON.stringify(entry)) as SemanticCacheEntry,
    );
  }

  async addToIndex(
    userId: string,
    provider: string,
    model: string,
    id: string,
    score: number,
  ): Promise<void> {
    const k = this.key(userId, provider, model);
    const list = this.index.get(k) ?? [];
    list.push({ id, score });
    this.index.set(k, list);
  }

  async trimIndex(
    userId: string,
    provider: string,
    model: string,
    keep: number,
  ): Promise<void> {
    const k = this.key(userId, provider, model);
    const list = this.index.get(k) ?? [];
    list.sort((a, b) => b.score - a.score);
    const trimmed = list.slice(keep);
    for (const r of trimmed) this.entries.delete(r.id);
    this.index.set(k, list.slice(0, keep));
  }

  async incrementHits(_id: string): Promise<void> {
    // no-op for tests
  }
}

function fakeEmbed(map: Record<string, number[]>) {
  return async (text: string): Promise<number[]> => {
    const v = map[text];
    if (!v) throw new Error(`unmapped fake embed: ${text}`);
    return v;
  };
}

const BASE_INPUT: SemanticLookupInput = {
  userId: "u1",
  provider: "nvidia",
  model: "model-x",
  reasoning: "medium",
  maxTokens: 1024,
  personalityFingerprint: "p-1",
  toolsFingerprint: "t-1",
  generationMode: "auto",
  prompt: "",
};

const BASE_STORE_INPUT: Omit<SemanticStoreInput, "prompt" | "answer"> = {
  userId: "u1",
  provider: "nvidia",
  model: "model-x",
  reasoning: "medium",
  maxTokens: 1024,
  personalityFingerprint: "p-1",
  toolsFingerprint: "t-1",
  generationMode: "auto",
};

const ANSWER = {
  blocks: [{ type: "text", markdown: "Node.js is a JS runtime." }],
  usage: { total_tokens: 100, prompt_tokens: 20, completion_tokens: 80 },
} as const;

async function primeStore(
  store: FakeSemanticStore,
  embed: (t: string) => Promise<number[]>,
  prompt: string,
  overrides: Partial<
    Omit<SemanticStoreInput, "prompt" | "answer" | "embed">
  > = {},
): Promise<void> {
  await storeSemantic(
    {
      ...BASE_STORE_INPUT,
      ...overrides,
      prompt,
      answer: {
        blocks: [...ANSWER.blocks],
        usage: { ...ANSWER.usage },
      },
    },
    { store, embed, expectedDim: DIM },
  );
}

describe("lookupSemantic / storeSemantic", () => {
  it("hits on simple paraphrase", async () => {
    const store = new FakeSemanticStore();
    const embed = fakeEmbed({
      "What is Node.js?": [1, 0, 0, 0],
      "What is Node.js used for?": [0.99, 0.01, 0, 0],
    });
    await primeStore(store, embed, "What is Node.js?");
    const lookup = await lookupSemantic(
      { ...BASE_INPUT, prompt: "What is Node.js used for?" },
      { store, embed, expectedDim: DIM, threshold: 0.9 },
    );
    expect(lookup).not.toBeNull();
    expect(lookup?.savedChatTokens).toBe(100);
    expect(lookup?.embeddingTokensCost).toBeGreaterThan(0);
    expect(lookup?.netSavedTokens).toBeLessThan(100);
  });

  it("misses for different user", async () => {
    const store = new FakeSemanticStore();
    const embed = fakeEmbed({
      "What is Node.js?": [1, 0, 0, 0],
      "What is Node.js used for?": [0.99, 0.01, 0, 0],
    });
    await primeStore(store, embed, "What is Node.js?");
    const lookup = await lookupSemantic(
      {
        ...BASE_INPUT,
        userId: "u2",
        prompt: "What is Node.js used for?",
      },
      { store, embed, expectedDim: DIM, threshold: 0.9 },
    );
    expect(lookup).toBeNull();
  });

  it("misses on negation mismatch", async () => {
    const store = new FakeSemanticStore();
    const embed = fakeEmbed({
      "What is Node.js?": [1, 0, 0, 0],
      "What is not Node.js?": [1, 0, 0, 0],
    });
    await primeStore(store, embed, "What is Node.js?");
    const lookup = await lookupSemantic(
      { ...BASE_INPUT, prompt: "What is not Node.js?" },
      { store, embed, expectedDim: DIM, threshold: 0.9 },
    );
    expect(lookup).toBeNull();
  });

  it("misses on number mismatch", async () => {
    const store = new FakeSemanticStore();
    const embed = fakeEmbed({
      "How many apples in 5 boxes?": [1, 0, 0, 0],
      "How many apples in 6 boxes?": [1, 0, 0, 0],
    });
    await primeStore(store, embed, "How many apples in 5 boxes?");
    const lookup = await lookupSemantic(
      { ...BASE_INPUT, prompt: "How many apples in 6 boxes?" },
      { store, embed, expectedDim: DIM, threshold: 0.9 },
    );
    expect(lookup).toBeNull();
  });

  it("misses on period mismatch", async () => {
    const store = new FakeSemanticStore();
    const embed = fakeEmbed({
      "What happened in 2020?": [1, 0, 0, 0],
      "What happened in 2021?": [1, 0, 0, 0],
    });
    await primeStore(store, embed, "What happened in 2020?");
    const lookup = await lookupSemantic(
      { ...BASE_INPUT, prompt: "What happened in 2021?" },
      { store, embed, expectedDim: DIM, threshold: 0.9 },
    );
    expect(lookup).toBeNull();
  });

  it("misses on different instructions (personality fingerprint)", async () => {
    const store = new FakeSemanticStore();
    const embed = fakeEmbed({
      "What is Node.js?": [1, 0, 0, 0],
    });
    await primeStore(store, embed, "What is Node.js?");
    const lookup = await lookupSemantic(
      {
        ...BASE_INPUT,
        personalityFingerprint: "p-2",
        prompt: "What is Node.js?",
      },
      { store, embed, expectedDim: DIM, threshold: 0.9 },
    );
    expect(lookup).toBeNull();
  });

  it("misses on different model", async () => {
    const store = new FakeSemanticStore();
    const embed = fakeEmbed({
      "What is Node.js?": [1, 0, 0, 0],
    });
    await primeStore(store, embed, "What is Node.js?");
    const lookup = await lookupSemantic(
      { ...BASE_INPUT, model: "model-y", prompt: "What is Node.js?" },
      { store, embed, expectedDim: DIM, threshold: 0.9 },
    );
    expect(lookup).toBeNull();
  });

  it("misses below threshold", async () => {
    const store = new FakeSemanticStore();
    const embed = fakeEmbed({
      "What is Node.js?": [1, 0, 0, 0],
      "What is quantum physics?": [0, 0, 0, 1],
    });
    await primeStore(store, embed, "What is Node.js?");
    const lookup = await lookupSemantic(
      { ...BASE_INPUT, prompt: "What is quantum physics?" },
      { store, embed, expectedDim: DIM, threshold: 0.9 },
    );
    expect(lookup).toBeNull();
  });

  it("bypasses time-sensitive prompts", async () => {
    const store = new FakeSemanticStore();
    const embed = fakeEmbed({
      "What is Node.js?": [1, 0, 0, 0],
      "What is the latest Node.js version?": [1, 0, 0, 0],
    });
    await primeStore(store, embed, "What is Node.js?");
    const lookup = await lookupSemantic(
      { ...BASE_INPUT, prompt: "What is the latest Node.js version?" },
      { store, embed, expectedDim: DIM, threshold: 0.9 },
    );
    expect(lookup).toBeNull();
  });

  it("returns null when store has no entries", async () => {
    const store = new FakeSemanticStore();
    const embed = fakeEmbed({
      "What is Node.js?": [1, 0, 0, 0],
    });
    const lookup = await lookupSemantic(
      { ...BASE_INPUT, prompt: "What is Node.js?" },
      { store, embed, expectedDim: DIM, threshold: 0.9 },
    );
    expect(lookup).toBeNull();
  });

  it("reports savings including embedding cost", async () => {
    const store = new FakeSemanticStore();
    const embed = fakeEmbed({
      "What is Node.js?": [1, 0, 0, 0],
      "What is Node.js used for?": [0.99, 0.01, 0, 0],
    });
    await primeStore(store, embed, "What is Node.js?");
    const lookup = await lookupSemantic(
      { ...BASE_INPUT, prompt: "What is Node.js used for?" },
      { store, embed, expectedDim: DIM, threshold: 0.9 },
    );
    expect(lookup).not.toBeNull();
    expect(lookup?.savedChatTokens).toBe(100);
    expect(lookup?.netSavedTokens).toBe(
      (lookup?.savedChatTokens ?? 0) - (lookup?.embeddingTokensCost ?? 0),
    );
  });
});

describe("isSemanticEligible", () => {
  const base = {
    prompt: "What is Node.js?",
    attachmentCount: 0,
    retrievedCount: 0,
    historyLength: 0,
    referenceAttachmentCount: 0,
    hasClarification: false,
    hasFileAction: false,
    hasTerminalIntent: false,
    hasMediaGeneration: false,
    hasPdfPlacement: false,
  };

  it("accepts simple informational first-turn", () => {
    expect(isSemanticEligible(base)).toBe(true);
  });

  it("rejects on attachments", () => {
    expect(isSemanticEligible({ ...base, attachmentCount: 1 })).toBe(false);
  });

  it("rejects on retrieval", () => {
    expect(isSemanticEligible({ ...base, retrievedCount: 2 })).toBe(false);
  });

  it("rejects on history", () => {
    expect(isSemanticEligible({ ...base, historyLength: 1 })).toBe(false);
  });

  it("rejects on reference attachment", () => {
    expect(isSemanticEligible({ ...base, referenceAttachmentCount: 1 })).toBe(
      false,
    );
  });

  it("rejects on clarification", () => {
    expect(isSemanticEligible({ ...base, hasClarification: true })).toBe(false);
  });

  it("rejects on file action", () => {
    expect(isSemanticEligible({ ...base, hasFileAction: true })).toBe(false);
  });

  it("rejects on terminal intent", () => {
    expect(isSemanticEligible({ ...base, hasTerminalIntent: true })).toBe(
      false,
    );
  });

  it("rejects on media generation", () => {
    expect(isSemanticEligible({ ...base, hasMediaGeneration: true })).toBe(
      false,
    );
  });

  it("rejects on pdf placement", () => {
    expect(isSemanticEligible({ ...base, hasPdfPlacement: true })).toBe(false);
  });

  it("rejects non-informational prompts", () => {
    expect(
      isSemanticEligible({ ...base, prompt: "Buatkan skrip Python" }),
    ).toBe(false);
  });

  it("rejects time-sensitive prompts", () => {
    expect(
      isSemanticEligible({
        ...base,
        prompt: "What is the latest Node.js version?",
      }),
    ).toBe(false);
  });
});
