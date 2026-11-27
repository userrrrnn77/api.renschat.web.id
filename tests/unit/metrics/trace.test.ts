import "../../eval/envDefaults.js";
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  requestContext,
  resolveTraceId,
} from "../../../src/middleware/requestContext.js";
import {
  createToolTracker,
  logTurnStart,
} from "../../../src/services/metrics/turnTrace.js";
import { getTool, registerTool } from "../../../src/services/tools/registry.js";
import { routeLabel } from "../../../src/services/metrics/metrics.js";
import { registry } from "../../../src/services/metrics/registry.js";

const TOOL = "trace_test_tool";
if (!getTool(TOOL)) {
  registerTool({
    name: TOOL,
    kind: "web",
    description: "test",
    schema: z.object({}),
    run: async () => ({ ok: true, content: "{}" }),
  });
}

function fakeResponse() {
  const res = new EventEmitter() as EventEmitter & {
    locals: Record<string, unknown>;
    headers: Record<string, string>;
    statusCode: number;
    setHeader: (k: string, v: string) => void;
  };
  res.locals = {};
  res.headers = {};
  res.statusCode = 200;
  res.setHeader = (k, v) => {
    res.headers[k] = v;
  };
  return res;
}

function scenario(ok: boolean) {
  const logs: Array<Record<string, unknown>> = [];
  const sink = {
    info: (obj: object) => {
      logs.push(obj as Record<string, unknown>);
    },
  };
  const res = fakeResponse();
  const req = {
    method: "POST",
    originalUrl: `/api/sessions/${"a".repeat(24)}/messages`,
    get: (name: string) =>
      name.toLowerCase() === "x-request-id" ? "req-12345678" : undefined,
  };
  requestContext(req as never, res as never, () => {});

  const traceId = String(res.locals.traceId);
  const runId = "6".repeat(24);
  logTurnStart({ traceId, runId }, { sessionId: "s1" }, sink);
  const tools = createToolTracker({ traceId, runId }, sink);
  tools.start("call_1", TOOL);
  tools.end("call_1", ok, ok ? undefined : "TOOL_EXECUTION_FAILED");
  res.emit("finish");
  return { logs, traceId, runId, res };
}

beforeEach(() => registry.reset());

describe("penelusuran request → turn → tool", () => {
  test("turn sukses: semua log memakai traceId dan runId yang sama", () => {
    const { logs, traceId, runId, res } = scenario(true);
    expect(res.headers["X-Request-Id"]).toBe("req-12345678");
    expect(traceId).toBe("req-12345678");
    expect(logs.map((l) => l.metric)).toEqual([
      "turn.start.v1",
      "turn.tool.start.v1",
      "turn.tool.v1",
    ]);
    for (const l of logs) {
      expect(l.traceId).toBe(traceId);
      expect(l.runId).toBe(runId);
    }
    const end = logs[2];
    expect(end.callId).toBe("call_1");
    expect(end.tool).toBe(TOOL);
    expect(end.ok).toBe(true);
    expect(end.errorCode).toBeUndefined();
  });

  test("turn gagal: tool end membawa errorCode dan korelasi yang sama", () => {
    const { logs, traceId, runId } = scenario(false);
    const end = logs[2];
    expect(end.traceId).toBe(traceId);
    expect(end.runId).toBe(runId);
    expect(end.ok).toBe(false);
    expect(end.errorCode).toBe("TOOL_EXECUTION_FAILED");
  });

  test("metrik tool terpisah per outcome dan bebas id", () => {
    const a = scenario(true);
    const b = scenario(false);
    const text = registry.render();
    expect(text).toContain(
      `renschat_tool_calls_total{tool="${TOOL}",outcome="ok"} 1`,
    );
    expect(text).toContain(
      `renschat_tool_calls_total{tool="${TOOL}",outcome="error"} 1`,
    );
    expect(text).toContain(
      'renschat_http_request_duration_seconds_count{method="POST",route="/api/sessions/:id/messages",status_class="2xx"} 2',
    );
    for (const secret of [
      a.traceId,
      a.runId,
      b.runId,
      "a".repeat(24),
      "call_1",
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  test("flush menutup tool yang belum selesai sebagai error", () => {
    const logs: Array<Record<string, unknown>> = [];
    const tools = createToolTracker(
      { traceId: "t-12345678", runId: "r" },
      { info: (obj) => void logs.push(obj as Record<string, unknown>) },
    );
    tools.start("c1", TOOL);
    expect(tools.openCount()).toBe(1);
    tools.flush("TURN_FAILED");
    expect(tools.openCount()).toBe(0);
    expect(logs[logs.length - 1].errorCode).toBe("TURN_FAILED");
  });

  test("trace id tidak valid diganti, yang valid dipertahankan", () => {
    expect(resolveTraceId("req-12345678")).toBe("req-12345678");
    expect(resolveTraceId("a b")).not.toBe("a b");
    expect(resolveTraceId(undefined)).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("routeLabel tidak membocorkan id atau path liar", () => {
    expect(routeLabel(`/api/sessions/${"b".repeat(24)}/messages?x=1`)).toBe(
      "/api/sessions/:id/messages",
    );
    expect(routeLabel("/api/sessions/abc/whatever")).toBe("/api/sessions");
    expect(routeLabel("/api/unknown-123")).toBe("other");
    expect(routeLabel("/internal/metrics")).toBe("/internal/metrics");
  });
});
