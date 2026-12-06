// src/services/tools/stagehandNvidia.ts
//
// Phase 16 — bring-your-own-LLM callback for Stagehand v4. Implements the
// `model: { generate }` contract documented at
// docs.stagehand.dev/v4/configuration/models#custom-models on top of any
// OpenAI-compatible `/chat/completions` endpoint (NVIDIA Integrate, vLLM,
// Ollama, etc.). Standalone: does not import `env` so the reader stays
// testable and secrets stay in one place (the caller in webReader.ts).
import type {
  StagehandGenerateFn,
  StagehandLLMContentBlock,
  StagehandLLMGenerateParams,
  StagehandLLMGenerateResult,
} from "./stagehandReader.js";

export interface NvidiaGenerateConfig {
  model: string;
  apiKey: string;
  baseURL: string;
  /** Per-call timeout; default 60s. */
  timeoutMs?: number;
  /**
   * Optional debug sink for the raw model response. Called once per
   * generate() with a truncated view of the parsed text + finishReason,
   * so Stagehand-driven failures (e.g. act returning "no actionable
   * element") can be traced back to what the model actually returned.
   */
  onDebug?: (message: string, meta: Record<string, unknown>) => void;
}

/**
 * Custom OpenAI-compatible endpoints don't need the `openai/` provider
 * prefix that Stagehand uses for native routing. Users frequently copy it
 * from OpenRouter/OpenAI docs; strip exactly one level so the value sent
 * over the wire matches the upstream model id.
 */
export function normalizeStagehandModelName(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith("openai/")
    ? trimmed.slice("openai/".length).trim()
    : trimmed;
}

interface OpenAIChatResponse {
  choices?: Array<{
    message?: { role?: string; content?: string | null };
    finish_reason?: string | null;
  }>;
  error?: { message?: string; code?: string | number };
}

function toOpenAIContent(
  content: StagehandLLMContentBlock | StagehandLLMContentBlock[],
): string | Array<Record<string, unknown>> {
  const blocks = Array.isArray(content) ? content : [content];
  // Pure text: send a single string (most compatible with OpenAI-
  // compatible servers, including NVIDIA Integrate).
  if (blocks.every((b) => b.type === "text")) {
    return blocks
      .map((b) => (b as { type: "text"; text: string }).text)
      .join("\n");
  }
  // Mixed / image: OpenAI multi-part content array.
  return blocks.map((b) =>
    b.type === "text"
      ? { type: "text", text: b.text }
      : {
          type: "image_url",
          image_url: { url: `data:${b.mimeType};base64,${b.data}` },
        },
  );
}

export function createNvidiaGenerate(
  config: NvidiaGenerateConfig,
): StagehandGenerateFn {
  const endpoint = config.baseURL.replace(/\/+$/, "") + "/chat/completions";
  const timeoutMs = config.timeoutMs ?? 60_000;
  const model = normalizeStagehandModelName(config.model);

  return async (
    params: StagehandLLMGenerateParams,
  ): Promise<StagehandLLMGenerateResult> => {
    if (params.responseFormat?.type !== "json_schema") {
      // Stagehand v4 only issues structured generations; anything else is
      // a protocol violation we surface loudly rather than silently
      // downgrade.
      throw new TypeError(
        "STAGEHAND_ONLY_STRUCTURED: expected responseFormat.type === 'json_schema'",
      );
    }

    const messages: Array<Record<string, unknown>> = [];
    if (params.systemPrompt) {
      messages.push({ role: "system", content: params.systemPrompt });
    }
    for (const m of params.messages) {
      messages.push({ role: m.role, content: toOpenAIContent(m.content) });
    }

    const schema =
      params.responseFormat.schema !== null &&
      typeof params.responseFormat.schema === "object"
        ? params.responseFormat.schema
        : {};

    const body: Record<string, unknown> = {
      model,
      messages,
      temperature: params.temperature ?? 0,
      response_format: {
        type: "json_schema",
        json_schema: {
          name: params.responseFormat.name,
          schema,
          strict: true,
        },
      },
    };

    const ac = new AbortController();
    const timer = setTimeout(
      () => ac.abort(new Error("stagehand-llm timeout")),
      timeoutMs,
    );
    timer.unref?.();

    let res: Response;
    try {
      res = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `STAGEHAND_LLM_HTTP_${res.status}: ${text.slice(0, 300)}`,
      );
    }

    const json = (await res.json()) as OpenAIChatResponse;
    if (json.error?.message) {
      throw new Error(`STAGEHAND_LLM_ERROR: ${json.error.message}`);
    }
    const text = json.choices?.[0]?.message?.content ?? "";
    config.onDebug?.("stagehand-llm response", {
      model,
      finishReason: json.choices?.[0]?.finish_reason ?? null,
      textLength: text.length,
      textPreview: text.slice(0, 500),
    });
    if (!text.trim()) {
      throw new Error("STAGEHAND_LLM_EMPTY: model returned no content");
    }

    let structured: unknown;
    try {
      structured = JSON.parse(text);
    } catch {
      throw new Error(
        "STAGEHAND_LLM_NON_JSON: model did not return valid JSON",
      );
    }

    return {
      role: "assistant",
      content: { type: "text", text },
      outputFormat: "json_schema",
      structuredContent: structured,
    };
  };
}
