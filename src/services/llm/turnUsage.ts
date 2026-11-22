import { AsyncLocalStorage } from "node:async_hooks";
import type { LlmProvider } from "./provider.js";
import type { Usage } from "./nvidiaClient.js";

type Call = {
  provider: string;
  model: string;
  usage?: Usage;
  elapsedMs: number;
};
const calls = new AsyncLocalStorage<Call[]>();
export const recordTurn = <T>(ledger: Call[], run: () => T) =>
  calls.run(ledger, run);
export function ledger(): Call[] {
  return [];
}

export function metered(provider: LlmProvider): LlmProvider {
  const entries = calls.getStore();
  if (!entries) return provider;
  return {
    name: provider.name,
    async *streamCompletion(input) {
      const start = performance.now();
      let usage: Usage | undefined;
      try {
        for await (const chunk of provider.streamCompletion(input)) {
          if (chunk.usage) usage = { ...usage, ...chunk.usage };
          yield chunk;
        }
      } finally {
        entries.push({
          provider: provider.name,
          model: input.model,
          elapsedMs: Math.round(performance.now() - start),
          usage,
        });
      }
    },
  };
}
export function usageSummary(
  entries: Call[],
  tariffJson = process.env.LLM_USD_PER_MILLION,
) {
  let rates: Record<string, { input: number; output: number }> = {};
  try {
    rates = JSON.parse(tariffJson ?? "{}") ?? {};
  } catch {
    /* pricing unavailable */
  }
  let tokens = 0,
    unreported = 0,
    cost = 0,
    unpriced = 0;
  for (const entry of entries) {
    const usage = entry.usage;
    const input = usage?.prompt_tokens,
      output = usage?.completion_tokens;
    const total =
      usage?.total_tokens ??
      (input != null && output != null ? input + output : undefined);
    if (total == null) unreported++;
    else tokens += total;
    const rate = rates[entry.provider + "/" + entry.model];
    if (
      input == null ||
      output == null ||
      !rate ||
      !Number.isFinite(rate.input) ||
      !Number.isFinite(rate.output) ||
      rate.input < 0 ||
      rate.output < 0
    )
      unpriced++;
    else cost += (input * rate.input + output * rate.output) / 1000000;
  }
  return {
    modelCalls: entries.length,
    reportedTokens: tokens,
    unreportedCalls: unreported,
    estimatedUsd: unpriced ? null : cost,
    unpricedCalls: unpriced,
    models: [...new Set(entries.map((e) => e.provider + "/" + e.model))],
  };
}
