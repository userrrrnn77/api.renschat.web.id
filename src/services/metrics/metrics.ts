// src/services/metrics/metrics.ts

import { env } from "../../config/env.js";
import { getTool } from "../tools/registry.js";
import { registry } from "./registry.js";

const values = (...items: string[]): ReadonlySet<string> => new Set(items);

const SHORT_BUCKETS = [
  0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600,
];
const TURN_BUCKETS = [0.5, 1, 2, 5, 10, 20, 30, 60, 90, 120, 300, 600, 1800];

const PHASES = values(
  "setup",
  "clarifying",
  "retrieving",
  "generating",
  "done",
  "none",
);
const STATUSES = values("done", "aborted", "error");
const BOOLEANS = values("true", "false");
const OUTCOMES = values("ok", "error", "aborted");
const ERROR_CODES = values(
  "none",
  "STREAM_ERROR",
  "MEDIA_TOOL_NOT_EXECUTED",
  "SAFETY_TIMEOUT",
  "SAFETY_AMBIGUOUS",
  "SAFETY_ERROR",
  "SAFETY_INPUT_TOO_LONG",
  "PROVIDER_ERROR",
  "PROVIDER_REFUSED",
  "RATE_LIMITED",
  "NETWORK_ERROR",
  "JOB_TIMEOUT",
  "UNKNOWN_ERROR",
  "OUTPUT_TRUNCATED",
  "INTERNAL",
  "NOT_FOUND",
  "UNAUTHORIZED",
  "BAD_REQUEST",
  "INVALID_PARAMS",
  "MEDIA_DISABLED",
  "FILE_ACTION_INCOMPLETE",
  "COMMAND_NOT_EXECUTED",
  "COMMAND_FAILED",
  "COMMAND_INVALID_INPUT",
  "COMMAND_TIMEOUT",
  "COMMAND_RATE_LIMIT",
  "COMMAND_NOT_ALLOWED",
);
const METHODS = values(
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "HEAD",
);
const STATUS_CLASSES = values("1xx", "2xx", "3xx", "4xx", "5xx");
const API_SEGMENTS = values(
  "health",
  "auth",
  "sessions",
  "files",
  "me",
  "jobs",
);
const INTERNAL_SEGMENTS = values("cron", "metrics");
const ROUTES = values(
  "/api/health",
  "/api/auth",
  "/api/sessions",
  "/api/sessions/:id/messages",
  "/api/files",
  "/api/me",
  "/api/jobs",
  "/internal/cron",
  "/internal/metrics",
  "other",
);

const httpDuration = registry.histogram({
  name: "renschat_http_request_duration_seconds",
  help: "HTTP request duration by normalized route.",
  labelNames: ["method", "route", "status_class"],
  allowed: { method: METHODS, route: ROUTES, status_class: STATUS_CLASSES },
  buckets: SHORT_BUCKETS,
});

const turnDuration = registry.histogram({
  name: "renschat_turn_duration_seconds",
  help: "End-to-end turn duration.",
  labelNames: ["status", "cached"],
  allowed: { status: STATUSES, cached: BOOLEANS },
  buckets: TURN_BUCKETS,
});

const phaseDuration = registry.histogram({
  name: "renschat_turn_phase_duration_seconds",
  help: "Time spent in each coordinator phase.",
  labelNames: ["phase"],
  allowed: { phase: PHASES },
  buckets: TURN_BUCKETS,
});

const turnsTotal = registry.counter({
  name: "renschat_turns_total",
  help: "Finished turns by status and error code.",
  labelNames: ["status", "cached", "partial", "error_code"],
  allowed: {
    status: STATUSES,
    cached: BOOLEANS,
    partial: BOOLEANS,
    error_code: ERROR_CODES,
  },
});

const turnsActive = registry.gauge({
  name: "renschat_turns_active",
  help: "Turns currently executing in this process.",
});

const slotDecisions = registry.counter({
  name: "renschat_turn_slot_decisions_total",
  help: "Turn slot reservation decisions.",
  labelNames: ["outcome", "scope", "backend"],
  allowed: {
    outcome: values("ok", "replayed", "rejected"),
    scope: values("none", "user", "global"),
    backend: values("redis", "memory"),
  },
});

const slotsActive = registry.gauge({
  name: "renschat_turn_slots_active",
  help: "Active turn slots at the last reservation.",
});

const cacheEvents = registry.counter({
  name: "renschat_prompt_cache_events_total",
  help: "Prompt cache events.",
  labelNames: ["result"],
  allowed: {
    result: values("hit", "miss", "invalid", "error", "store", "skip_large"),
  },
});

const llmCalls = registry.counter({
  name: "renschat_llm_calls_total",
  help: "Model calls by outcome and whether usage was reported.",
  labelNames: ["model", "phase", "outcome", "usage"],
  allowed: {
    phase: PHASES,
    outcome: OUTCOMES,
    usage: values("reported", "unreported"),
  },
});

const llmDuration = registry.histogram({
  name: "renschat_llm_call_duration_seconds",
  help: "Model stream duration.",
  labelNames: ["model", "phase"],
  allowed: { phase: PHASES },
  buckets: TURN_BUCKETS,
});

const llmTokens = registry.counter({
  name: "renschat_llm_tokens_total",
  help: "Tokens by source. reported = provider usage; estimated = local estimate for calls without usage.",
  labelNames: ["model", "phase", "kind", "source"],
  allowed: {
    phase: PHASES,
    kind: values("prompt", "completion", "total"),
    source: values("reported", "estimated"),
  },
});

const toolCalls = registry.counter({
  name: "renschat_tool_calls_total",
  help: "Tool calls by tool and outcome.",
  labelNames: ["tool", "outcome"],
  allowed: { outcome: values("ok", "error") },
});

const toolDuration = registry.histogram({
  name: "renschat_tool_duration_seconds",
  help: "Tool call duration.",
  labelNames: ["tool"],
  buckets: SHORT_BUCKETS,
});

const turnCost = registry.counter({
  name: "renschat_turn_cost_estimates_total",
  help: "Finished turns by whether an estimated cost could be computed.",
  labelNames: ["cost"],
  allowed: { cost: values("known", "unknown") },
});

const turnEstimatedUsd = registry.counter({
  name: "renschat_turn_estimated_usd_total",
  help: "Sum of estimated USD for turns with a known cost.",
});

const rssBytes = registry.gauge({
  name: "renschat_process_resident_memory_bytes",
  help: "Resident memory.",
});
const heapBytes = registry.gauge({
  name: "renschat_process_heap_used_bytes",
  help: "Heap used.",
});
const uptimeSeconds = registry.gauge({
  name: "renschat_process_uptime_seconds",
  help: "Process uptime.",
});

registry.addCollector(() => {
  const mem = process.memoryUsage();
  rssBytes.set({}, mem.rss);
  heapBytes.set({}, mem.heapUsed);
  uptimeSeconds.set({}, process.uptime());
});

// ─── label normalization ────────────────────────────────────────────────

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function routeLabel(url: string): string {
  const path = (url.split("?")[0] ?? "").trim();
  const segs = path
    .split("/")
    .filter(Boolean)
    .map((s) => (/^[a-f0-9]{24}$/i.test(s) || UUID_RE.test(s) ? ":id" : s));
  const [a, b, c, d] = segs;
  if (a === "api" && b !== undefined && API_SEGMENTS.has(b)) {
    if (b === "sessions" && c === ":id" && d === "messages") {
      return "/api/sessions/:id/messages";
    }
    return `/api/${b}`;
  }
  if (a === "internal" && b !== undefined && INTERNAL_SEGMENTS.has(b)) {
    return `/internal/${b}`;
  }
  return "other";
}

export function modelLabel(model: string | undefined): string {
  if (!model) return "none";
  const known = [
    env.MODEL_MAIN,
    env.MODEL_FAST,
    env.MODEL_VISION,
    env.MODEL_SAFETY,
    env.MODEL_SUMMARY,
  ].filter((m): m is string => typeof m === "string" && m.length > 0);
  return known.includes(model) ? model : "other";
}

export function toolLabel(name: string | undefined): string {
  if (!name) return "unknown";
  return getTool(name) ? name : "unknown";
}

export function reportedTotalTokens(usage?: {
  prompt_tokens?: number | undefined;
  completion_tokens?: number | undefined;
  total_tokens?: number | undefined;
}): number | undefined {
  if (!usage) return undefined;
  const total =
    usage.total_tokens ??
    (usage.prompt_tokens != null && usage.completion_tokens != null
      ? usage.prompt_tokens + usage.completion_tokens
      : undefined);
  return total !== undefined && Number.isFinite(total) && total >= 0
    ? total
    : undefined;
}

// ─── recorders ──────────────────────────────────────────────────────────

export function observeHttp(input: {
  method: string;
  url: string;
  status: number;
  seconds: number;
}): void {
  httpDuration.observe(
    {
      method: input.method.toUpperCase(),
      route: routeLabel(input.url),
      status_class: `${Math.floor(input.status / 100)}xx`,
    },
    input.seconds,
  );
}

export function turnStarted(): void {
  turnsActive.inc();
}

export function turnFinished(): void {
  turnsActive.dec();
}

export function observePhase(phase: string, seconds: number): void {
  phaseDuration.observe({ phase }, seconds);
}

export function recordTurnOutcome(input: {
  status: string;
  cached: boolean;
  partial: boolean;
  errorCode?: string | undefined;
  durationMs: number;
}): void {
  turnsTotal.inc({
    status: input.status,
    cached: input.cached,
    partial: input.partial,
    error_code: input.errorCode ?? "none",
  });
  turnDuration.observe(
    { status: input.status, cached: input.cached },
    input.durationMs / 1000,
  );
}

export function recordSlotDecision(input: {
  outcome: "ok" | "replayed" | "rejected";
  scope: "none" | "user" | "global";
  backend: "redis" | "memory";
  globalCount: number;
}): void {
  slotDecisions.inc({
    outcome: input.outcome,
    scope: input.scope,
    backend: input.backend,
  });
  slotsActive.set({}, input.globalCount);
}

export function slotReleased(): void {
  slotsActive.set({}, Math.max(0, slotsActive.get({}) - 1));
}

export function recordCache(
  result: "hit" | "miss" | "invalid" | "error" | "store" | "skip_large",
): void {
  cacheEvents.inc({ result });
}

export interface LlmCallMetric {
  model: string;
  phase: string;
  outcome: "ok" | "error" | "aborted";
  elapsedMs: number;
  usage?:
    | {
        prompt_tokens?: number | undefined;
        completion_tokens?: number | undefined;
        total_tokens?: number | undefined;
      }
    | undefined;
  estPromptTokens: number;
  estCompletionTokens: number;
}

export function recordLlmCall(call: LlmCallMetric): void {
  const model = modelLabel(call.model);
  const phase = call.phase;
  const total = reportedTotalTokens(call.usage);
  const reported = total !== undefined;

  llmCalls.inc({
    model,
    phase,
    outcome: call.outcome,
    usage: reported ? "reported" : "unreported",
  });
  llmDuration.observe({ model, phase }, call.elapsedMs / 1000);

  if (reported) {
    const prompt = call.usage?.prompt_tokens;
    const completion = call.usage?.completion_tokens;
    if (prompt != null && Number.isFinite(prompt)) {
      llmTokens.inc(
        { model, phase, kind: "prompt", source: "reported" },
        prompt,
      );
    }
    if (completion != null && Number.isFinite(completion)) {
      llmTokens.inc(
        { model, phase, kind: "completion", source: "reported" },
        completion,
      );
    }
    llmTokens.inc({ model, phase, kind: "total", source: "reported" }, total);
    return;
  }

  llmTokens.inc(
    { model, phase, kind: "prompt", source: "estimated" },
    call.estPromptTokens,
  );
  llmTokens.inc(
    { model, phase, kind: "completion", source: "estimated" },
    call.estCompletionTokens,
  );
  llmTokens.inc(
    { model, phase, kind: "total", source: "estimated" },
    call.estPromptTokens + call.estCompletionTokens,
  );
}

export function recordToolCall(
  name: string | undefined,
  ok: boolean,
  elapsedMs?: number,
): void {
  const tool = toolLabel(name);
  toolCalls.inc({ tool, outcome: ok ? "ok" : "error" });
  if (elapsedMs !== undefined) toolDuration.observe({ tool }, elapsedMs / 1000);
}

export function recordCostEstimate(estimatedUsd: number | null): void {
  if (estimatedUsd === null) {
    turnCost.inc({ cost: "unknown" });
    return;
  }
  turnCost.inc({ cost: "known" });
  if (estimatedUsd > 0) turnEstimatedUsd.inc({}, estimatedUsd);
}

export function renderMetrics(): string {
  return registry.render();
}
