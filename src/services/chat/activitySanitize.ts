// src/services/chat/activitySanitize.ts
//
// Phase 5 — bound and sanitize activity step output before it is emitted
// over SSE and persisted in the message activity snapshot.
//
// Strips:
//   - host paths (workspace/root/home) so users never see sandbox paths
//   - obvious secrets (api keys, bearer tokens, password literals)
// Truncates to head+tail to keep `activity.upsert` payloads bounded.

const HOST_PATH_RE =
  /(?:^|[\s"'`])((?:\/var\/renschat|\/root|\/home)\/[^\s"'`]*)/g;
const SECRET_RE =
  /(?:\b(?:api[_-]?key|secret|password|passwd|bearer|authorization|token)\b\s*[:=]\s*)([^\s"']+)/gi;

function stripSecretsAndPaths(raw: string): string {
  return raw
    .replace(SECRET_RE, (_, _value: string) => "***")
    .replace(HOST_PATH_RE, (_, _path: string) => "[path]");
}

/**
 * Bound output to `maxBytes` (UTF-8), head+tail when truncated. Always
 * runs secret/path stripping first. Returns empty string for empty
 * input — callers should omit `output` in that case if they prefer.
 */
export function sanitizeActivityOutput(
  raw: string | null | undefined,
  maxBytes = 2048,
): string {
  if (!raw) return "";
  const cleaned = stripSecretsAndPaths(raw);
  if (Buffer.byteLength(cleaned, "utf8") <= maxBytes) return cleaned;
  const buf = Buffer.from(cleaned, "utf8");
  const half = Math.max(0, Math.floor(maxBytes / 2));
  return `${buf.subarray(0, half).toString("utf8")}\n…\n${buf
    .subarray(-half)
    .toString("utf8")}`;
}

/**
 * Normalize a subject for display. Keeps relative paths (validated by
 * workspace files layer) and strips any absolute prefix that might leak
 * a host path from a bug. Bounded to `maxLen`.
 */
export function sanitizeActivitySubject(
  raw: string | null | undefined,
  maxLen = 120,
): string {
  if (!raw) return "";
  const cleaned = raw
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(HOST_PATH_RE, () => "");
  return cleaned.slice(0, maxLen);
}
