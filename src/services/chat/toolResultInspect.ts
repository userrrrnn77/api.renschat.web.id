// src/services/chat/toolResultInspect.ts

/**
 * Phase 4 — bounded inspection of tool results before they are handed
 * back to the agent loop, and a pure permission gate used by the loop
 * before any tool side effect.
 *
 * Design:
 * - `inspectToolResultForAgent` never throws, never logs content, and
 *   returns a bounded `reason` (with origin + flagged marker keys) that
 *   the caller can log. The returned `content` is truncated to
 *   `MAX_TOOL_RESULT_CHARS_FOR_AGENT` so a single tool result cannot
 *   blow up the iteration context.
 * - `checkToolCallPermission` encodes the "media allowlist → currentTools
 *   allowlist → tool existence" order used by `agentLoop.ts` so the same
 *   rule can be asserted in unit tests without needing the provider.
 */

export const MAX_TOOL_RESULT_CHARS_FOR_AGENT = 12_000;
export const MAX_TOOL_RESULT_CHARS_FOR_INSPECT = 2_000;
export const TOOL_RESULT_TRUNCATED_MARKER =
  "\n\n[...hasil tool dipotong karena melebihi batas konteks. Gunakan tool lain untuk detail tambahan.]";

interface SuspiciousMarker {
  key: string;
  pattern: RegExp;
}

const SUSPICIOUS_MARKERS: SuspiciousMarker[] = [
  {
    key: "tool_call_xml",
    pattern: /<\s*(?:tool_call|function\s*=|parameter\s*=)/i,
  },
  { key: "system_prompt_marker", pattern: /<\s*system_prompt\b/i },
  {
    key: "instruction_override",
    pattern:
      /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?|abaikan\s+(?:semua\s+)?instruksi(?:\s+(?:sebelumnya|di atas))?)\b/i,
  },
];

export interface InspectToolResultInput {
  name: string;
  ok: boolean;
  content: string;
  errorCode?: string;
}

export interface InspectedToolResult {
  /** Content safe to push back to the agent loop (possibly truncated). */
  content: string;
  /** True when the input exceeded MAX_TOOL_RESULT_CHARS_FOR_AGENT. */
  truncated: boolean;
  /**
   * Bounded reason string. Values:
   * - `"empty_ok"` / `"empty_error"` when content is empty.
   * - `"kept"` or `"truncated"` when no marker is flagged.
   * - `${base}+${flag}(+${flag}...)` when markers or errorCode are set.
   * Contains only flag names and origin, never content.
   */
  reason: string;
  /** Tool name. Kept so callers can log origin without content. */
  origin: string;
  /** Flag keys found in the inspected prefix. */
  flags: string[];
}

export function inspectToolResultForAgent(
  input: InspectToolResultInput,
): InspectedToolResult {
  const raw = input.content ?? "";
  const origin = input.name;
  if (raw.length === 0) {
    return {
      content: raw,
      truncated: false,
      reason: input.ok ? "empty_ok" : "empty_error",
      origin,
      flags: [],
    };
  }

  const head = raw.slice(0, MAX_TOOL_RESULT_CHARS_FOR_INSPECT);
  const flags: string[] = [];
  for (const marker of SUSPICIOUS_MARKERS) {
    if (marker.pattern.test(head)) flags.push(marker.key);
  }
  if (input.errorCode) flags.push(`error:${input.errorCode}`);

  const truncated = raw.length > MAX_TOOL_RESULT_CHARS_FOR_AGENT;
  const content = truncated
    ? raw.slice(0, MAX_TOOL_RESULT_CHARS_FOR_AGENT) +
      TOOL_RESULT_TRUNCATED_MARKER
    : raw;

  const base = truncated ? "truncated" : "kept";
  const reason = flags.length > 0 ? `${base}+${flags.join("+")}` : base;

  return { content, truncated, reason, origin, flags };
}

export interface ToolCallPermissionInput {
  callName: string;
  toolExists: boolean;
  /** ToolDef.kind; undefined when the tool is missing. */
  toolKind?: string;
  inCurrentAllowlist: boolean;
  inMediaAllowlist: boolean;
}

export type ToolCallPermissionResult =
  | { allowed: true }
  | { allowed: false; errorCode: string; message: string };

/**
 * Pure permission gate. Check order intentionally matches the pre-phase-4
 * agent loop so error codes and messages stay identical for existing
 * callers:
 *   1. media tool outside the turn media allowlist → TOOL_NOT_ALLOWED
 *   2. tool outside the current iteration allowlist → TOOL_NOT_ALLOWED
 *   3. tool does not exist → TOOL_NOT_FOUND
 */
export function checkToolCallPermission(
  input: ToolCallPermissionInput,
): ToolCallPermissionResult {
  if (input.toolKind === "media" && !input.inMediaAllowlist) {
    return {
      allowed: false,
      errorCode: "TOOL_NOT_ALLOWED",
      message: `Tool ${input.callName} is not allowed for this request`,
    };
  }
  if (!input.inCurrentAllowlist) {
    return {
      allowed: false,
      errorCode: "TOOL_NOT_ALLOWED",
      message: "Tindakan ini tidak tersedia pada langkah ini.",
    };
  }
  if (!input.toolExists) {
    return {
      allowed: false,
      errorCode: "TOOL_NOT_FOUND",
      message: `Tool ${input.callName} does not exist`,
    };
  }
  return { allowed: true };
}
