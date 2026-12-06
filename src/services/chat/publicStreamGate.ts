// src/services/chat/publicStreamGate.ts
//
// Phase 5 — single decision point for public (user-visible) streaming
// text before emit and before persistence.
//
// Emitter map (see agentLoop.ts wiring):
//   text stream     gate → FenceParser → publishLine → emitter.delta (SSE)
//                   gate.approved → visibleText → emitter.end (persist)
//   structured blk  same path (FenceParser routes non-text blocks)
//   atomic block    BlockEmitter.emitAtomic (unchanged)
//   final message   message.end via streamTurn (idempotent)
//   replay          run.status + research.progress only; blocks rebuild
//                   from the stored message built from gate-approved text.
//
// Buffering design (avoid per-token sanitizer scan):
//   - Buffer until bufferChars OR waitLimitMs, whichever hits first.
//   - On flush, hand the whole batch to the sanitizer once.
//   - Cross-chunk overlap is provided by StreamingResponseSanitizer's
//     internal TAIL_HOLD, so the gate does not add another overlap.
//   - Decisions (hold/emit) are recorded with bounded size and no
//     content, so they are safe to log.

import {
  StreamingResponseSanitizer,
  sanitizeFinalText,
} from "./responseSanitizer.js";

export const PUBLIC_GATE_DEFAULT_BUFFER_CHARS = 96;
export const PUBLIC_GATE_DEFAULT_WAIT_LIMIT_MS = 40;

export type PublicDecisionKind = "emit" | "hold";
export type PublicGateFinishReason = "done" | "abort" | "error" | "timeout";

export interface PublicDecisionRecord {
  kind: PublicDecisionKind;
  reason: string;
  pendingChars: number;
  emittedChars: number;
  atMs: number;
}

export interface PublicGateConfig {
  bufferChars?: number;
  waitLimitMs?: number;
}

export interface PublicGateStats {
  totalApproved: number;
  decisionsCount: number;
  /** Time from gate creation until the first chunk arrived. */
  firstChunkLatencyMs: number | null;
  /** Time from gate creation until the first approved emit. */
  firstApprovedLatencyMs: number | null;
  /** Overhead added by gate buffering (approved - chunk arrival). */
  gateOverheadMs: number | null;
}

const MAX_RETAINED_DECISIONS = 256;

export class PublicStreamGate {
  private pending = "";
  private sanitizer = new StreamingResponseSanitizer();
  private approvedBuffer = "";
  private decisions: PublicDecisionRecord[] = [];
  private startedAt: number;
  private lastFlushAt: number;
  private firstChunkAt: number | null = null;
  private firstApprovedAt: number | null = null;
  private closed = false;

  private readonly bufferChars: number;
  private readonly waitLimitMs: number;

  constructor(
    private readonly onEmit: (chunk: string) => void,
    config: PublicGateConfig = {},
    private readonly now: () => number = () => performance.now(),
  ) {
    this.bufferChars =
      config.bufferChars !== undefined && config.bufferChars > 0
        ? Math.floor(config.bufferChars)
        : PUBLIC_GATE_DEFAULT_BUFFER_CHARS;
    this.waitLimitMs =
      config.waitLimitMs !== undefined && config.waitLimitMs > 0
        ? Math.floor(config.waitLimitMs)
        : PUBLIC_GATE_DEFAULT_WAIT_LIMIT_MS;
    this.startedAt = this.now();
    this.lastFlushAt = this.startedAt;
  }

  /**
   * Push a raw model chunk. Accumulates until `bufferChars` or
   * `waitLimitMs`; then runs the sanitizer once on the batch and emits
   * approved output via `onEmit`. Returns the emitted string (or "").
   */
  push(chunk: string): string {
    if (this.closed || !chunk) return "";
    if (this.firstChunkAt === null) this.firstChunkAt = this.now();
    this.pending += chunk;

    const elapsed = this.now() - this.lastFlushAt;
    const bufferFull = this.pending.length >= this.bufferChars;
    const waitElapsed = elapsed >= this.waitLimitMs;

    if (!bufferFull && !waitElapsed) {
      this.record({
        kind: "hold",
        reason: "accumulating",
        pendingChars: this.pending.length,
        emittedChars: 0,
      });
      return "";
    }

    this.lastFlushAt = this.now();
    return this.drain(false);
  }

  /**
   * Finalize the gate. All reasons drain pending through the sanitizer;
   * the sanitizer itself drops any partial-tag tail. `reason` only
   * affects logging. Idempotent.
   */
  finalize(reason: PublicGateFinishReason): string {
    if (this.closed) return "";
    this.closed = true;
    const out = this.drain(true);
    this.record({
      kind: "emit",
      reason: `finalize_${reason}`,
      pendingChars: 0,
      emittedChars: out.length,
    });
    return out;
  }

  /** Approved text so far (no normalization). */
  get approved(): string {
    return this.approvedBuffer;
  }

  /** Approved text with final normalization. Source of truth for persistence. */
  get approvedForPersist(): string {
    return sanitizeFinalText(this.approvedBuffer);
  }

  get decisionsLog(): readonly PublicDecisionRecord[] {
    return this.decisions;
  }

  stats(): PublicGateStats {
    const firstChunkLatencyMs =
      this.firstChunkAt !== null
        ? Math.round(this.firstChunkAt - this.startedAt)
        : null;
    const firstApprovedLatencyMs =
      this.firstApprovedAt !== null
        ? Math.round(this.firstApprovedAt - this.startedAt)
        : null;
    const gateOverheadMs =
      this.firstApprovedAt !== null && this.firstChunkAt !== null
        ? Math.round(this.firstApprovedAt - this.firstChunkAt)
        : null;
    return {
      totalApproved: this.approvedBuffer.length,
      decisionsCount: this.decisions.length,
      firstChunkLatencyMs,
      firstApprovedLatencyMs,
      gateOverheadMs,
    };
  }

  private drain(final: boolean): string {
    const input = this.pending;
    this.pending = "";
    let safe = input ? this.sanitizer.push(input) : "";
    if (final) safe += this.sanitizer.finish();

    if (!safe) {
      this.record({
        kind: "hold",
        reason: final ? "final_empty" : "sanitizer_hold",
        pendingChars: input.length,
        emittedChars: 0,
      });
      return "";
    }

    this.emit(safe, final ? "final_emit" : "buffer_emit");
    return safe;
  }

  private emit(chunk: string, reason: string): void {
    if (!chunk) return;
    this.approvedBuffer += chunk;
    if (this.firstApprovedAt === null) this.firstApprovedAt = this.now();
    this.record({
      kind: "emit",
      reason,
      pendingChars: 0,
      emittedChars: chunk.length,
    });
    try {
      this.onEmit(chunk);
    } catch {
      // Client may have disconnected; the gate is fire-and-forget.
    }
  }

  private record(entry: Omit<PublicDecisionRecord, "atMs">): void {
    this.decisions.push({
      ...entry,
      atMs: Math.round(this.now() - this.startedAt),
    });
    if (this.decisions.length > MAX_RETAINED_DECISIONS) {
      this.decisions.splice(0, this.decisions.length - MAX_RETAINED_DECISIONS);
    }
  }
}
