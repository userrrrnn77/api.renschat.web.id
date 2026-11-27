// src/services/metrics/trace.ts

import { AsyncLocalStorage } from "node:async_hooks";

export interface TraceContext {
  traceId: string;
  runId: string;
  sessionId: string;
  phase: string;
}

const store = new AsyncLocalStorage<TraceContext>();

export function withTrace<T>(ctx: TraceContext, run: () => T): T {
  return store.run(ctx, run);
}

export function currentTrace(): TraceContext | undefined {
  return store.getStore();
}

export function setTracePhase(phase: string): void {
  const ctx = store.getStore();
  if (ctx) ctx.phase = phase;
}
