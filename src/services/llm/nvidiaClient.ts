// src/services/llm/nvidiaClient.ts

import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";

// ─── Types (subset OpenAI-compatible, sesuai PRD §2) ────────────────────────

export type Role = "system" | "user" | "assistant" | "tool";

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface ChatMessage {
  role: Role;
  content: string | ContentPart[];
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export type ToolChoice =
  | "auto"
  | "none"
  | { type: "function"; function: { name: string } };

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  tool_choice?: ToolChoice;
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  stream?: boolean;
  extra?: Record<string, unknown>;
}

export interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface StreamDelta {
  role?: Role;
  content?: string | null;
  // Nama field reasoning belum pasti (probe yang menentukan). Dukung dua
  // kandidat umum; agentLoop hanya akan pakai yang benar-benar muncul.
  reasoning?: string | null;
  reasoning_content?: string | null;
  tool_calls?: Array<{
    index: number;
    id?: string;
    type?: "function";
    function?: { name?: string; arguments?: string };
  }>;
}

export interface StreamChunk {
  id: string;
  model: string;
  choices: Array<{
    index: number;
    delta: StreamDelta;
    finish_reason: string | null;
  }>;
  usage?: Usage;
}

export interface ChatResponse {
  id: string;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: "assistant";
      content: string | null;
      reasoning_content?: string | null;
      tool_calls?: ToolCall[];
    };
    finish_reason: string | null;
  }>;
  usage?: Usage;
}

// ─── Error types ────────────────────────────────────────────────────────────

export class UpstreamError extends Error {
  readonly status: number;
  readonly bodyText: string;
  constructor(status: number, bodyText: string) {
    super(`NVIDIA upstream ${status}: ${bodyText.slice(0, 300)}`);
    this.name = "UpstreamError";
    this.status = status;
    this.bodyText = bodyText;
  }
}

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 3; // percobaan pertama + 2 retry
const RETRY_BASE_MS = 500;
const FIRST_TOKEN_TIMEOUT_MS = 240_000;
const IDLE_TIMEOUT_MS = 120_000;

function isRetriable(err: unknown): boolean {
  return err instanceof UpstreamError && RETRY_STATUS.has(err.status);
}

function backoff(attempt: number): Promise<void> {
  const delay = RETRY_BASE_MS * 2 ** (attempt - 1);
  return new Promise((r) => setTimeout(r, delay));
}

// ─── HTTP ───────────────────────────────────────────────────────────────────

async function postJson<T>(
  path: string,
  body: unknown,
  signal: AbortSignal,
): Promise<T> {
  const res = await fetch(`${env.NVIDIA_BASE_URL}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.NVIDIA_API_KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new UpstreamError(res.status, text);
  }
  return (await res.json()) as T;
}

// ─── Non-streaming chat ─────────────────────────────────────────────────────

const CHAT_TIMEOUT_MS = 120_000;

export async function chat(
  req: ChatRequest,
  signal?: AbortSignal,
  timeoutMs: number = CHAT_TIMEOUT_MS,
): Promise<ChatResponse> {
  const { extra, ...rest } = req;
  const body = { ...rest, ...(extra || {}), stream: false };

  const ac = new AbortController();
  const timer = setTimeout(
    () => ac.abort(new Error("chat timeout")),
    timeoutMs,
  );
  timer.unref?.();

  const onExtAbort = (): void => ac.abort();
  if (signal) {
    if (signal.aborted) ac.abort();
    else signal.addEventListener("abort", onExtAbort, { once: true });
  }
  const effective = ac.signal;

  let lastErr: unknown;
  try {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        return await postJson<ChatResponse>(
          "/chat/completions",
          body,
          effective,
        );
      } catch (err) {
        lastErr = err;
        if (
          effective.aborted ||
          !isRetriable(err) ||
          attempt === MAX_ATTEMPTS
        ) {
          throw err;
        }
        logger.warn(
          { attempt, status: (err as UpstreamError).status },
          "chat retry",
        );
        await backoff(attempt);
      }
    }
    throw lastErr;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onExtAbort);
  }
}

// ─── Streaming chat (async generator) ───────────────────────────────────────

export async function* chatStream(
  req: ChatRequest,
  externalSignal?: AbortSignal,
): AsyncGenerator<StreamChunk, void, void> {
  const { extra, ...rest } = req;
  const body = { ...rest, ...(extra || {}), stream: true };

  let attempt = 0;
  // Fase 1 — retry sekali bila first-token timeout (upstream long-tail).
  // Tidak mengubah FIRST_TOKEN_TIMEOUT_MS; hanya menambah percobaan.
  let firstTokenTimeoutRetries = 0;
  const FIRST_TOKEN_TIMEOUT_RETRY_LIMIT = 1;
  while (attempt < MAX_ATTEMPTS) {
    attempt += 1;
    let yieldedAny = false;

    const ac = new AbortController();
    const onExternalAbort = (): void => ac.abort();
    if (externalSignal) {
      if (externalSignal.aborted) return;
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    let timer = setTimeout(
      () => ac.abort(new Error("first-token timeout")),
      FIRST_TOKEN_TIMEOUT_MS,
    );
    const resetTimer = (ms: number): void => {
      clearTimeout(timer);
      timer = setTimeout(() => ac.abort(new Error("idle timeout")), ms);
    };

    try {
      const res = await fetch(`${env.NVIDIA_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.NVIDIA_API_KEY}`,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new UpstreamError(res.status, text);
      }
      if (!res.body) {
        throw new Error("upstream response has no body");
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        if (!yieldedAny) yieldedAny = true;
        resetTimer(IDLE_TIMEOUT_MS);

        buffer += decoder.decode(value, { stream: true });

        while (true) {
          const match = /\r?\n\r?\n/.exec(buffer);
          if (!match) break;
          const rawEvent = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);

          for (const rawLine of rawEvent.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (data === "" || data === "[DONE]") {
              if (data === "[DONE]") return;
              continue;
            }
            let frame: unknown;

            try {
              frame = JSON.parse(data);
            } catch {
              throw new UpstreamError(502, "Invalid JSON in NVIDIA stream");
            }

            if (
              frame === null ||
              typeof frame !== "object" ||
              Array.isArray(frame)
            ) {
              throw new UpstreamError(502, "Invalid NVIDIA stream event");
            }

            const event = frame as Record<string, unknown>;

            if (
              event.error != null ||
              (event.detail != null && !Array.isArray(event.choices))
            ) {
              const detail = event.error ?? event.detail;
              const info =
                detail !== null && typeof detail === "object"
                  ? (detail as Record<string, unknown>)
                  : undefined;

              const rawStatus = info?.status ?? info?.code ?? event.status;
              const status = Number(rawStatus);
              const message =
                typeof detail === "string"
                  ? detail
                  : typeof info?.message === "string"
                    ? info.message
                    : "NVIDIA returned an error event";

              throw new UpstreamError(
                Number.isInteger(status) && status >= 400 && status <= 599
                  ? status
                  : 502,
                message,
              );
            }

            if (event.choices != null && !Array.isArray(event.choices)) {
              throw new UpstreamError(
                502,
                "Invalid choices field in NVIDIA stream",
              );
            }

            if (!Array.isArray(event.choices)) {
              if (!event.usage) continue;
              event.choices = [];
            }

            const parsed = event as unknown as StreamChunk;

            if (parsed.choices?.[0]?.finish_reason) {
              logger.info(
                {
                  finish_reason: parsed.choices[0].finish_reason,
                  hasDelta: Boolean(parsed.choices[0].delta),
                  hasUsage: Boolean(parsed.usage),
                  completion_tokens: parsed.usage?.completion_tokens,
                },
                "[diag] stream final chunk",
              );
            }
            yield parsed;
          }
        }
      }
      return;
    } catch (err) {
      const externalAborted = externalSignal?.aborted === true;
      const errMsg = (err as Error)?.message ?? "";
      const isFirstTokenTimeout =
        errMsg === "first-token timeout" && !yieldedAny;
      const timeoutRetriable =
        isFirstTokenTimeout &&
        firstTokenTimeoutRetries < FIRST_TOKEN_TIMEOUT_RETRY_LIMIT;
      if (timeoutRetriable) firstTokenTimeoutRetries += 1;

      const retriable = isRetriable(err) || timeoutRetriable;

      if (yieldedAny || externalAborted || attempt >= MAX_ATTEMPTS) {
        throw err;
      }
      logger.warn(
        {
          attempt,
          status: (err as UpstreamError).status,
        },
        "stream retry",
      );
      await backoff(attempt);
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }
}
