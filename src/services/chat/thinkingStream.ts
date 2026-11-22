// src/services/chat/thinkingStream.ts
export interface ThinkingForwarder {
  push: (delta: string) => void;
  flush: () => void;
  end: () => void;
}

export function createThinkingForwarder(
  send: (event: string, data: unknown) => void,
  opts: { enabled: boolean; flushMs?: number },
): ThinkingForwarder {
  let startedAt: number | null = null;
  let ended = false;

  return {
    push(delta) {
      if (!opts.enabled || ended || !delta || startedAt !== null) return;
      startedAt = Date.now();
      send("thinking.delta", { delta: "…" });
    },
    flush() {
      // The activity indicator is sent immediately.
    },
    end() {
      if (!opts.enabled || ended) return;
      ended = true;
      send("thinking.end", {
        durationMs: startedAt === null ? 0 : Date.now() - startedAt,
      });
    },
  };
}
