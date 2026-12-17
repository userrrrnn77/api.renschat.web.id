import { AsyncLocalStorage } from "node:async_hooks";
import type { LlmProvider, NormalizedChunk } from "./provider.js";
import { recordLlmCall } from "../metrics/metrics.js";
import { currentTrace } from "../metrics/trace.js";
import { stampTurnVersion } from "../eval/turnVersion.js";
import type { Usage } from "./nvidiaClient.js";

type Call = {
  provider: string;
  model: string;
  usage?: Usage | undefined;
  elapsedMs: number;
  phase?: string;
  outcome?: "ok" | "error" | "aborted";
  estPromptTokens?: number;
  estCompletionTokens?: number;
};

const CHARS_PER_TOKEN = 4;

function chunkChars(chunk: NormalizedChunk): number {
  let n = (chunk.content?.length ?? 0) + (chunk.thinking?.length ?? 0);
  for (const tc of chunk.toolCalls ?? []) {
    n +=
      (tc.function?.name?.length ?? 0) + (tc.function?.arguments?.length ?? 0);
  }
  return n;
}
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
      const phase = currentTrace()?.phase ?? "none";
      const promptChars = input.messages.reduce(
        (n, m) =>
          n +
          (typeof m.content === "string"
            ? m.content.length
            : m.content.reduce(
                (k, part) => k + (part.type === "text" ? part.text.length : 0),
                0,
              )),
        0,
      );
      let usage: Usage | undefined;
      let outcome: "ok" | "error" | "aborted" = "ok";
      let outputChars = 0;
      try {
        for await (const chunk of provider.streamCompletion(input)) {
          if (chunk.usage) usage = { ...usage, ...chunk.usage };
          outputChars += chunkChars(chunk);
          yield chunk;
        }
      } catch (err) {
        outcome = input.signal.aborted ? "aborted" : "error";
        throw err;
      } finally {
        if (outcome === "ok" && input.signal.aborted) outcome = "aborted";
        const entry: Call = {
          provider: provider.name,
          model: input.model,
          elapsedMs: Math.round(performance.now() - start),
          usage,
          phase,
          outcome,
          estPromptTokens: Math.ceil(promptChars / CHARS_PER_TOKEN),
          estCompletionTokens: Math.ceil(outputChars / CHARS_PER_TOKEN),
        };
        entries.push(entry);
        try {
          recordLlmCall({
            model: entry.model,
            phase,
            outcome,
            elapsedMs: entry.elapsedMs,
            usage,
            estPromptTokens: entry.estPromptTokens ?? 0,
            estCompletionTokens: entry.estCompletionTokens ?? 0,
          });
        } catch {
          // metrics must never break a turn
        }

        // Phase 1: link this runId to the actual prompt/context/model and
        // reasoning used. Idempotent ($setOnInsert in recordRunVersion),
        // fire-and-forget, and never blocks or breaks the stream.
        const trace = currentTrace();
        if (trace?.runId) {
          const systemMsg = input.messages.find((m) => m.role === "system");
          const prompt = (() => {
            const content = systemMsg?.content;
            if (typeof content === "string") return content;
            if (!Array.isArray(content)) return "";
            let out = "";
            for (const part of content) {
              if (
                part &&
                typeof part === "object" &&
                "type" in part &&
                (part as { type: string }).type === "text" &&
                "text" in part &&
                typeof (part as { text: unknown }).text === "string"
              ) {
                out += (part as { text: string }).text;
              }
            }
            return out;
          })();
          const reasoning =
            (input as { reasoning?: string }).reasoning ?? "unknown";
          const maxTokens = (input as { maxTokens?: number }).maxTokens ?? 0;
          void stampTurnVersion({
            runId: trace.runId,
            prompt,
            model: input.model,
            reasoning,
            maxTokens,
          }).catch(() => {
            // version identity is best-effort and must never break a turn
          });
        }
      }
    },
  };
}

function usageModelId({ provider, model }: Call): string {
  return model.startsWith(provider + "/") ? model : provider + "/" + model;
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
    unpriced = 0,
    estimated = 0;
  for (const entry of entries) {
    const usage = entry.usage;
    const input = usage?.prompt_tokens,
      output = usage?.completion_tokens;
    const total =
      usage?.total_tokens ??
      (input != null && output != null ? input + output : undefined);
    if (total == null) {
      unreported++;
      estimated +=
        (entry.estPromptTokens ?? 0) + (entry.estCompletionTokens ?? 0);
    } else tokens += total;
    const rate =
      rates[usageModelId(entry)] ?? rates[entry.provider + "/" + entry.model];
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
  // Phase 5: label sumber token untuk turn ini.
  // `reported` = seluruh model call menyertakan usage → angka pasti dari
  // provider. `estimated` = minimal satu call tanpa usage → angka partial
  // dan konsumen tidak boleh memperlakukannya sebagai total pasti.
  const tokenSource: "reported" | "estimated" =
    entries.length > 0 && unreported === 0 ? "reported" : "estimated";
  return {
    modelCalls: entries.length,
    reportedTokens: tokens,
    estimatedTokens: estimated, // udah
    unreportedCalls: unreported,
    tokenSource,
    estimatedUsd: unpriced ? null : cost,
    unpricedCalls: unpriced,
    models: [...new Set(entries.map(usageModelId))],
  };
}
