// src/services/chat/thinkingStream.ts
export type ThinkingEndState = "done" | "failed" | "stopped";

export interface ThinkingForwarder {
  push: (delta: string) => void;
  flush: () => void;
  /**
   * Phase 1 — tutup thinking dan teruskan state ke akumulator activity.
   * `state` default "done"; abort → "stopped", error iterasi → "failed".
   */
  end: (state?: ThinkingEndState) => void;
}

export function createThinkingForwarder(
  send: (event: string, data: unknown) => void,
  opts: {
    enabled: boolean;
    flushMs?: number;
    /**
     * Phase 1 — dipanggil TEPAT saat thinking benar-benar mulai (delta
     * pertama). Mengembalikan id stabil untuk akumulator `activity` atau
     * `null` bila cap tercapai.
     */
    onStart?: () => string | null;
    /** Phase 1 — dipanggil saat `end()`; menerima id + state final. */
    onEnd?: (id: string | null, state: ThinkingEndState) => void;
  },
): ThinkingForwarder {
  let startedAt: number | null = null;
  let ended = false;
  let thinkingId: string | null = null;

  return {
    push(delta) {
      // Phase 7b — teruskan isi reasoning asli. Provider nvidia
      // (`nvidia.ts`/`openaiCompat.ts`) sudah memetakan
      // `delta.reasoning_content ?? delta.reasoning` ke
      // `NormalizedChunk.thinking`, dan agentLoop memanggil `push` dengan
      // nilai itu. `onStart` hanya dipanggil sekali; tiap delta
      // berikutnya tetap dikirim sebagai `thinking.delta` dengan isi
      // asli, bukan literal "…".
      if (!opts.enabled || ended || !delta) return;
      if (startedAt === null) {
        startedAt = Date.now();
        thinkingId = opts.onStart?.() ?? null;
      }
      send("thinking.delta", { delta });
    },
    flush() {
      // The activity indicator is sent immediately.
    },
    end(state: ThinkingEndState = "done") {
      if (!opts.enabled || ended) return;
      ended = true;
      opts.onEnd?.(thinkingId, state);
      send("thinking.end", {
        durationMs: startedAt === null ? 0 : Date.now() - startedAt,
      });
    },
  };
}
