// src/services/metrics/turnTrace.ts

import { logger } from "../../config/logger.js";
import { recordToolCall, toolLabel } from "./metrics.js";

export interface TraceIds {
  traceId: string;
  runId: string;
}

export interface LogSink {
  info: (obj: object, msg: string) => void;
}

const defaultSink: LogSink = {
  info: (obj, msg) => logger.info(obj, msg),
};

export function logTurnStart(
  ids: TraceIds,
  extra: { sessionId: string },
  log: LogSink = defaultSink,
): void {
  log.info(
    {
      metric: "turn.start.v1",
      traceId: ids.traceId,
      runId: ids.runId,
      sessionId: extra.sessionId,
    },
    "turn start",
  );
}

export function createToolTracker(ids: TraceIds, log: LogSink = defaultSink) {
  const open = new Map<string, { name: string; at: number }>();

  function finish(callId: string, ok: boolean, errorCode?: string): void {
    const started = open.get(callId);
    open.delete(callId);
    const elapsedMs =
      started === undefined
        ? undefined
        : Math.round(performance.now() - started.at);
    recordToolCall(started?.name, ok, elapsedMs);
    log.info(
      {
        metric: "turn.tool.v1",
        traceId: ids.traceId,
        runId: ids.runId,
        callId,
        tool: toolLabel(started?.name),
        ok,
        ...(ok ? {} : { errorCode: errorCode ?? "UNKNOWN_TOOL_ERROR" }),
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      },
      "tool outcome",
    );
  }

  return {
    start(callId: string, name: string): void {
      open.set(callId, { name, at: performance.now() });
      log.info(
        {
          metric: "turn.tool.start.v1",
          traceId: ids.traceId,
          runId: ids.runId,
          callId,
          tool: toolLabel(name),
        },
        "tool start",
      );
    },
    end(callId: string, ok: boolean, errorCode?: string): void {
      finish(callId, ok, errorCode);
    },
    flush(errorCode: string): void {
      for (const callId of [...open.keys()]) finish(callId, false, errorCode);
    },
    openCount(): number {
      return open.size;
    },
  };
}
