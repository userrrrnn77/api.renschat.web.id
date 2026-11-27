import "../../eval/envDefaults.js";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  ledger,
  metered,
  recordTurn,
  usageSummary,
} from "../../../src/services/llm/turnUsage.js";
import { registry } from "../../../src/services/metrics/registry.js";
import { buildTurnUsageDoc } from "../../../src/services/metrics/turnUsageLedger.js";
import type {
  LlmProvider,
  NormalizedChunk,
  StreamCompletionInput,
} from "../../../src/services/llm/provider.js";
import { Types } from "mongoose";

const INPUT: StreamCompletionInput = {
  model: "m",
  messages: [{ role: "user", content: "halo dunia" }],
  maxTokens: 10,
  reasoning: "off",
  signal: new AbortController().signal,
};

function fake(chunks: NormalizedChunk[]): LlmProvider {
  return {
    name: "fake",
    async *streamCompletion() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

async function run(chunks: NormalizedChunk[]) {
  const entries = ledger();
  await recordTurn(entries, async () => {
    for await (const _ of metered(fake(chunks)).streamCompletion(INPUT)) {
      void _;
    }
  });
  return entries;
}

const ids = () => ({
  userId: new Types.ObjectId(),
  sessionId: new Types.ObjectId(),
  runId: new Types.ObjectId(),
});

beforeEach(() => registry.reset());

describe("usage terlapor vs tidak dilaporkan", () => {
  test("usage terlapor menghasilkan token reported", async () => {
    const entries = await run([
      { content: "halo" },
      { usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } },
    ]);
    const text = registry.render();
    expect(text).toContain('usage="reported"');
    expect(text).toContain('kind="total",source="reported"} 12');
    expect(text).not.toContain('source="estimated"');
    expect(usageSummary(entries).reportedTokens).toBe(12);
  });

  test("tanpa usage: tidak ada seri reported, hanya estimated", async () => {
    const entries = await run([{ content: "halo" }]);
    const text = registry.render();
    expect(text).toContain('usage="unreported"');
    expect(text).toContain('source="estimated"');
    expect(text).not.toContain('source="reported"');
    const summary = usageSummary(entries);
    expect(summary.unreportedCalls).toBe(1);
    expect(summary.estimatedTokens).toBeGreaterThan(0);
  });

  test("biaya: null bila tarif tidak ada, angka bila lengkap, 0 bila tanpa call", async () => {
    const reported = await run([
      { usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 } },
    ]);
    expect(usageSummary(reported, "{}").estimatedUsd).toBeNull();
    expect(
      usageSummary(reported, '{"fake/m":{"input":1,"output":2}}').estimatedUsd,
    ).toBe(3);
    expect(usageSummary([], "{}").estimatedUsd).toBe(0);
  });

  test("dokumen ledger: token tak terlapor disimpan null, bukan nol", async () => {
    const unreported = await run([{ content: "halo" }]);
    const docNull = buildTurnUsageDoc(
      { ...ids(), status: "done", cached: false },
      usageSummary(unreported, "{}"),
    );
    expect(docNull.reportedTokens).toBeNull();
    expect(docNull.estimatedUsd).toBeNull();

    const docZero = buildTurnUsageDoc(
      { ...ids(), status: "done", cached: true },
      usageSummary([], "{}"),
    );
    expect(docZero.reportedTokens).toBe(0);
    expect(docZero.estimatedUsd).toBe(0);
    expect(docZero.modelCalls).toBe(0);
  });

  test("label model tak dikenal menjadi other", async () => {
    await run([{ content: "x" }]);
    expect(registry.render()).toContain('model="other"');
  });
});