// src/services/llm/providerErrors.ts
//
// Phase 4 — error provider bertipe. Dipisah dari nvidiaClient agar modul
// lifecycle stream dan errorClassify bisa memakainya tanpa import melingkar.

export class UpstreamError extends Error {
  readonly status: number;
  declare readonly bodyText: string;
  constructor(status: number, bodyText: string) {
    super(`NVIDIA upstream ${status}`);
    this.name = "UpstreamError";
    this.status = status;
    // Non-enumerable: tetap bisa dibaca kode, tidak ikut terserialisasi log.
    Object.defineProperty(this, "bodyText", {
      value: bodyText,
      enumerable: false,
    });
  }
}

export type TimeoutPhase = "first_response" | "idle";

/** Timeout provider (bukan deadline agent/job). Public code: PROVIDER_TIMEOUT. */
export class ProviderTimeoutError extends Error {
  readonly code = "PROVIDER_TIMEOUT" as const;
  readonly phase: TimeoutPhase;
  readonly elapsedMs: number;
  readonly attempt: number;
  constructor(phase: TimeoutPhase, elapsedMs: number, attempt: number) {
    super(`provider ${phase} timeout after ${Math.round(elapsedMs)}ms`);
    this.name = "ProviderTimeoutError";
    this.phase = phase;
    this.elapsedMs = elapsedMs;
    this.attempt = attempt;
  }
}

/** Stream ditutup (EOF) sebelum finish_reason / [DONE]. */
export class ProviderStreamEndedError extends Error {
  readonly code = "PROVIDER_STREAM_ENDED" as const;
  readonly semanticDelivered: boolean;
  constructor(semanticDelivered: boolean) {
    super("provider stream ended before finish/[DONE]");
    this.name = "ProviderStreamEndedError";
    this.semanticDelivered = semanticDelivered;
  }
}

const RETRY_STATUS: ReadonlySet<number> = new Set([429, 500, 502, 503, 504]);

export function isRetriableStatus(status: number): boolean {
  return RETRY_STATUS.has(status);
}
