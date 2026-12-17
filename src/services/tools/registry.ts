// src/services/tools/registry.ts

import type { z } from "zod";
import type { Types } from "mongoose";
import type { Block } from "../blocks/schemas.js";
import type { ClarificationQuestion } from "../orchestrator/clarification.js";
import type { GenerationPlan } from "../generation/plan.js";

export interface ToolContext {
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  messageId: Types.ObjectId;
  abortSignal: AbortSignal;
  emit: (event: string, data: unknown) => void;
  /** Emit block atomik (start+end) sekaligus. */
  emitBlock: (block: Block) => void;
  /** Iterasi loop (0-based). */
  iteration: number;
  /** Plan generation turn ini (model/engine/kredit diputus server, §5.2). */
  generation: GenerationPlan;
  /**
   * Minta klarifikasi ke user (hold-and-resume). Bila tidak tersedia,
   * tool yang butuh klarifikasi harus fallback ke perilaku lama.
   */
  askClarification?: (q: ClarificationQuestion) => Promise<string[]>;
  /**
   * Phase 5 — patch the current tool step's FE-visible detail fields.
   * Bound by the agent loop to `activity.patchStep(\`tool:${callId}\`)`.
   * Optional so tests that construct `ToolContext` inline keep working.
   */
  updateActivity?: (patch: {
    subject?: string;
    command?: string;
    exitCode?: number | null;
    output?: string;
    jobId?: string;
    jobStatus?:
      | "queued"
      | "running"
      | "cancelling"
      | "succeeded"
      | "failed"
      | "cancelled"
      | "expired"
      | "pending";
  }) => void;
}

export interface ToolResult {
  ok: boolean;
  errorCode?: string;
  /** JSON text ≤2KB dikirim balik ke model. */
  content: string;
  /** Kalau true, giliran diakhiri setelah tool ini. */
  endTurn?: boolean;
  /**
   * Phase 3 — penutupan workspace eksplisit (terpisah dari endTurn /
   * endTurnByChoices). Agent loop menutup tool step sekali, memblok call
   * workspace sisa, lalu menjawab dengan `summary` deterministik.
   */
  workspaceStop?: {
    reason: "pending" | "infra" | "limit";
    summary: string;
  };
}

export interface ToolDef {
  name: string;
  kind: "ui" | "file" | "attachment" | "command" | "media" | "web" | "workspace";
  description: string;
  schema: z.ZodTypeAny;
  maxResultChars?: number;
  run: (args: unknown, ctx: ToolContext) => Promise<ToolResult>;
}

const registry = new Map<string, ToolDef>();

export function registerTool(tool: ToolDef): void {
  if (registry.has(tool.name)) {
    throw new Error(`Tool already registered: ${tool.name}`);
  }
  registry.set(tool.name, tool);
}

export function getTool(name: string): ToolDef | undefined {
  return registry.get(name);
}

export function listTools(): ToolDef[] {
  return [...registry.values()];
}

export function listToolNames(): string[] {
  return [...registry.keys()];
}

const MAX_TOOL_RESULT_LEN = 2048;

/**
 * Truncate tool result string, preserving JSON validity when possible.
 * Naive `.slice(0, maxLen)` on a JSON string produces malformed JSON
 * (`{"ok":true,"content":"...cut...`) which confuses the model on the
 * next tool iteration. We try two recovery strategies:
 *   1. Cut at the last complete `}` or `]` and validate with JSON.parse.
 *   2. Wrap the preview in a valid `{ok:false, error:"RESULT_TRUNCATED"}`
 *      envelope so the model still gets readable content.
 */
export function truncateResult(
  s: string,
  maxLen = MAX_TOOL_RESULT_LEN,
): string {
  if (s.length <= maxLen) return s;

  // Measure the serialized envelope, including escaping and surrogate pairs.
  if (maxLen < 4) return maxLen >= 1 ? "0" : "";
  const wrap = (n: number) =>
    JSON.stringify({
      ok: false,
      error: "RESULT_TRUNCATED",
      preview: s.slice(0, n),
    });
  if (wrap(0).length > maxLen) return "null";
  let lo = 0;
  let hi = Math.min(s.length, maxLen);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (wrap(mid).length <= maxLen) lo = mid;
    else hi = mid - 1;
  }
  return wrap(lo);
}

export function errorResult(
  code: string,
  message: string,
  hint?: unknown,
  maxLen = MAX_TOOL_RESULT_LEN,
): ToolResult {
  const payload: Record<string, unknown> = {
    ok: false,
    error: code,
    message,
  };
  if (hint !== undefined) payload.hint = hint;
  return {
    ok: false,
    errorCode: code,
    content: truncateResult(JSON.stringify(payload), maxLen),
  };
}

export function okResult(
  data: Record<string, unknown>,
  maxLen = MAX_TOOL_RESULT_LEN,
): ToolResult {
  return {
    ok: true,
    content: truncateResult(JSON.stringify({ ok: true, ...data }), maxLen),
  };
}
