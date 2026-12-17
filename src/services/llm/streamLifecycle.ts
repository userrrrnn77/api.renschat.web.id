// src/services/llm/streamLifecycle.ts
//
// Phase 4 — lifecycle stream chat-completion yang dapat dites tanpa
// jaringan: deadline berbasis delta semantik, retry hanya sebelum ada
// delta semantik yang diteruskan, backoff abortable, dan cleanup reader/
// timer/listener di semua jalur. Retry hanya di scope satu call ini;
// tidak pernah me-replay turn.
import { logger } from "../../config/logger.js";
import type { StreamChunk } from "./nvidiaClient.js";
import {
  ProviderStreamEndedError,
  ProviderTimeoutError,
  UpstreamError,
  isRetriableStatus,
  type TimeoutPhase,
} from "./providerErrors.js";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
export type SleepFn = (ms: number, signal: AbortSignal) => Promise<void>;

export interface StreamConfig {
  url: string;
  apiKey: string;
  body: unknown;
  externalSignal?: AbortSignal;
  fetchImpl?: FetchLike;
  /** Berlaku sampai delta semantik pertama (termasuk menunggu header). */
  firstResponseTimeoutMs: number;
  /** Dihitung dari delta semantik terakhir. Keepalive tidak memperpanjang. */
  idleTimeoutMs: number;
  /** Setelah finish_reason, tunggu usage/[DONE] sebentar lalu tutup normal. */
  postFinishGraceMs: number;
  maxAttempts: number;
  timeoutRetryLimit: number;
  retryBaseMs: number;
  now?: () => number;
  sleep?: SleepFn;
}

export const INVALID_JSON_BODY = "Invalid JSON in NVIDIA stream";

function abortError(): DOMException {
  return new DOMException("Aborted", "AbortError");
}

// ── Progres ──────────────────────────────────────────────────────────────

export class StreamProgress {
  receivedBytes = 0;
  deliveredSemanticDelta = false;
  firstSemanticAt: number | null = null;
  lastSemanticAt: number | null = null;
  constructor(readonly startedAt: number) {}
  markSemantic(at: number): void {
    this.deliveredSemanticDelta = true;
    if (this.firstSemanticAt === null) this.firstSemanticAt = at;
    this.lastSemanticAt = at;
  }
}

/**
 * Delta semantik: content non-whitespace, reasoning non-kosong, atau
 * fragmen tool-call (nama/argumen non-kosong). Role-only, usage-only,
 * comment dan whitespace bukan kemajuan semantik. Isi tidak pernah dilog.
 */
export function isSemanticDelta(chunk: StreamChunk): boolean {
  for (const choice of chunk.choices ?? []) {
    const d = choice.delta;
    if (!d) continue;
    if (typeof d.content === "string" && d.content.trim().length > 0) {
      return true;
    }
    if (
      typeof d.reasoning_content === "string" &&
      d.reasoning_content.length > 0
    ) {
      return true;
    }
    if (typeof d.reasoning === "string" && d.reasoning.length > 0) return true;
    for (const tc of d.tool_calls ?? []) {
      if (tc.function?.name && tc.function.name.length > 0) return true;
      if (tc.function?.arguments && tc.function.arguments.length > 0) {
        return true;
      }
    }
  }
  return false;
}

function isWhitespaceOnly(chunk: StreamChunk): boolean {
  if (chunk.usage || !chunk.choices || chunk.choices.length === 0) return false;
  return chunk.choices.every((c) => {
    const d = c.delta;
    return (
      !c.finish_reason &&
      !!d &&
      !(d.tool_calls && d.tool_calls.length > 0) &&
      !d.reasoning_content &&
      !d.reasoning &&
      typeof d.content === "string" &&
      d.content.length > 0 &&
      d.content.trim().length === 0
    );
  });
}

// ── SSE parser (tahan frame terfragmentasi) ──────────────────────────────

function dataLines(raw: string): string[] {
  const out: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue; // comment/keepalive/event:/id:
    const data = line.slice(5).trim();
    if (data === "") continue;
    out.push(data);
  }
  return out;
}

export class SseFrameParser {
  private buffer = "";

  push(text: string): string[] {
    this.buffer += text;
    const out: string[] = [];
    while (true) {
      const match = /\r?\n\r?\n/.exec(this.buffer);
      if (!match) break;
      const raw = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      out.push(...dataLines(raw));
    }
    return out;
  }

  /** Sisa buffer saat EOF (frame terakhir tanpa baris kosong penutup). */
  flush(): string[] {
    const raw = this.buffer;
    this.buffer = "";
    return raw.trim() ? dataLines(raw) : [];
  }
}

export function parseStreamData(data: string): StreamChunk | null {
  let frame: unknown;
  try {
    frame = JSON.parse(data);
  } catch {
    throw new UpstreamError(502, INVALID_JSON_BODY);
  }

  if (frame === null || typeof frame !== "object" || Array.isArray(frame)) {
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
      Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502,
      message,
    );
  }

  if (event.choices != null && !Array.isArray(event.choices)) {
    throw new UpstreamError(502, "Invalid choices field in NVIDIA stream");
  }
  if (!Array.isArray(event.choices)) {
    if (!event.usage) return null;
    event.choices = [];
  }
  return event as unknown as StreamChunk;
}

// ── Deadline helper ──────────────────────────────────────────────────────

type Bounded<T> =
  | { kind: "value"; value: T }
  | { kind: "timeout" }
  | { kind: "aborted" };

async function bounded<T>(
  p: Promise<T>,
  ms: number,
  signal: AbortSignal,
): Promise<Bounded<T>> {
  const wrapped = p.then((value) => ({ kind: "value" as const, value }));
  wrapped.catch(() => {}); // jangan jadi unhandled bila kalah balapan
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const guard = new Promise<Bounded<T>>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "timeout" }), Math.max(0, ms));
    onAbort = () => resolve({ kind: "aborted" });
    if (signal.aborted) resolve({ kind: "aborted" });
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([wrapped, guard]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

const defaultSleep: SleepFn = (ms, signal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

function isRetriableError(err: unknown): boolean {
  if (err instanceof UpstreamError) return isRetriableStatus(err.status);
  if (err instanceof ProviderTimeoutError)
    return err.phase === "first_response";
  if (err instanceof ProviderStreamEndedError) return true;
  return false;
}

// ── Satu percobaan stream ────────────────────────────────────────────────

async function* attemptStream(
  cfg: StreamConfig,
  progress: StreamProgress,
  ac: AbortController,
  attempt: number,
  now: () => number,
): AsyncGenerator<StreamChunk, void, void> {
  const doFetch: FetchLike = cfg.fetchImpl ?? ((u, i) => fetch(u, i));

  const phase = (): TimeoutPhase =>
    progress.firstSemanticAt === null ? "first_response" : "idle";
  const remaining = (): number =>
    progress.firstSemanticAt === null
      ? progress.startedAt + cfg.firstResponseTimeoutMs - now()
      : (progress.lastSemanticAt ?? 0) + cfg.idleTimeoutMs - now();
  const timeoutError = (): ProviderTimeoutError =>
    new ProviderTimeoutError(phase(), now() - progress.startedAt, attempt);

  const fetched = await bounded(
    doFetch(cfg.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify(cfg.body),
      signal: ac.signal,
    }),
    remaining(),
    ac.signal,
  );
  if (fetched.kind === "aborted") throw abortError();
  if (fetched.kind === "timeout") throw timeoutError();
  const res = fetched.value;

  if (!res.ok) {
    const text = await bounded(
      res.text().catch(() => ""),
      Math.min(5_000, Math.max(0, remaining())),
      ac.signal,
    );
    throw new UpstreamError(
      res.status,
      text.kind === "value" ? text.value : "",
    );
  }
  if (!res.body) throw new Error("upstream response has no body");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseFrameParser();
  let sawFinish = false;
  let sawDone = false;
  let finishAt = 0;
  const pendingWs: StreamChunk[] = [];

  function* emit(data: string): Generator<StreamChunk, boolean, void> {
    if (data === "[DONE]") {
      sawDone = true;
      return true;
    }
    const chunk = parseStreamData(data);
    if (!chunk) return false;

    const finishReason = chunk.choices?.find(
      (c) => c.finish_reason,
    )?.finish_reason;
    if (finishReason && !sawFinish) {
      sawFinish = true;
      finishAt = now();
      logger.info(
        {
          finish_reason: finishReason,
          hasUsage: Boolean(chunk.usage),
          completion_tokens: chunk.usage?.completion_tokens,
        },
        "[diag] stream final chunk",
      );
    }

    if (isSemanticDelta(chunk)) {
      // Whitespace tertahan dilepas dulu agar urutan konten terjaga.
      for (const held of pendingWs.splice(0)) yield held;
      progress.markSemantic(now());
      yield chunk;
    } else if (isWhitespaceOnly(chunk) && !progress.deliveredSemanticDelta) {
      // Belum ada delta semantik: tahan, supaya retry tidak menggandakan
      // whitespace yang sudah terkirim.
      pendingWs.push(chunk);
    } else {
      yield chunk;
    }
    return false;
  }

  try {
    while (true) {
      const budget = sawFinish
        ? finishAt + cfg.postFinishGraceMs - now()
        : remaining();
      const r = await bounded(reader.read(), budget, ac.signal);
      if (r.kind === "aborted") throw abortError();
      if (r.kind === "timeout") {
        if (sawFinish) return; // finish sudah valid; tidak menunggu lebih lama
        throw timeoutError();
      }

      const { done, value } = r.value;
      if (done) {
        try {
          for (const data of parser.flush()) {
            if (yield* emit(data)) break;
          }
        } catch (err) {
          // Frame terakhir terpotong → diklasifikasikan sebagai EOF prematur.
          if (
            !(
              err instanceof UpstreamError && err.bodyText === INVALID_JSON_BODY
            )
          ) {
            throw err;
          }
        }
        if (sawFinish || sawDone) return;
        throw new ProviderStreamEndedError(progress.deliveredSemanticDelta);
      }

      progress.receivedBytes += value.byteLength;
      for (const data of parser.push(decoder.decode(value, { stream: true }))) {
        if (yield* emit(data)) return;
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

// ── Orkestrasi retry ─────────────────────────────────────────────────────

export async function* runChatStream(
  cfg: StreamConfig,
): AsyncGenerator<StreamChunk, void, void> {
  const now = cfg.now ?? (() => performance.now());
  const sleep = cfg.sleep ?? defaultSleep;
  const ext = cfg.externalSignal;
  let timeoutRetries = 0;

  for (let attempt = 1; attempt <= cfg.maxAttempts; attempt += 1) {
    if (ext?.aborted) throw abortError();

    const progress = new StreamProgress(now());
    const ac = new AbortController();
    const onExternalAbort = (): void => ac.abort();
    ext?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      yield* attemptStream(cfg, progress, ac, attempt, now);
      return;
    } catch (err) {
      if (ext?.aborted) throw err;

      let retriable = !progress.deliveredSemanticDelta && isRetriableError(err);
      if (retriable && err instanceof ProviderTimeoutError) {
        if (timeoutRetries >= cfg.timeoutRetryLimit) retriable = false;
        else timeoutRetries += 1;
      }
      const willRetry = retriable && attempt < cfg.maxAttempts;

      logger.warn(
        {
          metric: "llm.stream.failure.v1",
          errorName: err instanceof Error ? err.name : "unknown",
          phase: err instanceof ProviderTimeoutError ? err.phase : undefined,
          status: err instanceof UpstreamError ? err.status : undefined,
          attempt,
          elapsedMs: Math.round(now() - progress.startedAt),
          receivedBytes: progress.receivedBytes,
          semanticDelivered: progress.deliveredSemanticDelta,
          willRetry,
        },
        "llm stream failed",
      );

      if (!willRetry) throw err;
      await sleep(
        cfg.retryBaseMs * 2 ** (attempt - 1),
        ext ?? new AbortController().signal,
      );
      if (ext?.aborted) throw abortError();
    } finally {
      ext?.removeEventListener("abort", onExternalAbort);
      ac.abort(); // lepas koneksi fetch pada semua jalur
    }
  }
}
