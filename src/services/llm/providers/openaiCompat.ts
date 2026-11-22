// src/services/llm/providers/openaiCompat.ts
import { env } from "../../../config/env.js";
import { mapReasoning } from "../reasoningMap.js";
import type {
  LlmProvider,
  NormalizedChunk,
  StreamCompletionInput,
} from "../provider.js";
import { UpstreamError } from "../nvidiaClient.js";
import type { StreamChunk } from "../nvidiaClient.js";

export class OpenAICompatProvider implements LlmProvider {
  name = "openai_compat";

  async *streamCompletion(
    input: StreamCompletionInput,
  ): AsyncGenerator<NormalizedChunk, void, void> {
    const supported = process.env.LLM_TOOL_MODELS?.split(",").map((name) =>
      name.trim(),
    );
    if (input.tools?.length && supported && !supported.includes(input.model)) {
      throw new UpstreamError(400, "model does not support requested tools");
    }
    const extra = mapReasoning("openai_compat", input.model, input.reasoning);

    const body = {
      model: input.model,
      messages: input.messages,
      ...(input.tools?.length
        ? { tools: input.tools, tool_choice: input.toolChoice ?? "auto" }
        : {}),
      max_tokens: input.maxTokens,
      stream: true,
      ...(process.env.LLM_STREAM_USAGE === "true"
        ? { stream_options: { include_usage: true } }
        : {}),
      ...extra,
    };

    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(120000)]);
    const request = () =>
      fetch(`${env.LLM_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.LLM_API_KEY}`,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify(body),
        signal,
      });

    let res = await request();
    if ([429, 502, 503, 504].includes(res.status)) {
      await res.body?.cancel();
      await new Promise<void>((resolve, reject) => {
        signal.throwIfAborted();
        const abort = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", abort);
          resolve();
        }, 500);
        signal.addEventListener("abort", abort, { once: true });
      });
      res = await request();
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new UpstreamError(
        res.ok ? 502 : res.status,
        "model request failed",
      );
    }

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finished = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          if (!finished)
            throw new UpstreamError(502, "incomplete model stream");
          break;
        }
        buffer += decoder.decode(value, { stream: true });

        while (true) {
          const match = /\r?\n\r?\n/.exec(buffer);
          if (!match) break;
          const rawEvent = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);

          for (const line of rawEvent.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) continue;
            const data = trimmed.slice(5).trim();
            if (data === "[DONE]") return;
            if (!data) continue;

            try {
              const parsed = JSON.parse(data) as StreamChunk;
              if (parsed.choices[0]?.finish_reason) finished = true;
              const delta = parsed.choices[0]?.delta;
              if (!delta) {
                if (parsed.usage) yield { usage: parsed.usage };
                continue;
              }
              yield {
                content: delta.content ?? undefined,
                thinking:
                  delta.reasoning_content ?? delta.reasoning ?? undefined,
                toolCalls: delta.tool_calls,
                usage: parsed.usage,
                finishReason: parsed.choices[0]?.finish_reason ?? null,
              };
            } catch {
              throw new UpstreamError(502, "invalid model stream");
            }
          }
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}
