// src/services/worker/errors.ts
export type ErrorClass = "permanent" | "transient";

const PERMANENT_CODES = new Set([
  "INVALID",
  "INVALID_INPUT",
  "BAD_REQUEST",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "ENTITLEMENT_REQUIRED",
  "INSUFFICIENT_CREDITS",
  "PROVIDER_REFUSED",
  "VALIDATION_ERROR",
  "ASSET_EXPIRED",
  "MEDIA_DISABLED",
]);

const PERMANENT_HTTP = new Set([400, 401, 403, 404, 410, 422]);

const PERMANENT_TEXT =
  /invalid|forbidden|unauthorized|not\s+found|entitlement|exceeded|unsupported|refused|disallowed/i;

export function classifyError(err: unknown): ErrorClass {
  if (!err) return "transient";
  const obj = err as { code?: unknown; status?: unknown; message?: unknown };
  if (typeof obj.code === "string" && PERMANENT_CODES.has(obj.code)) {
    return "permanent";
  }
  if (typeof obj.status === "number" && PERMANENT_HTTP.has(obj.status)) {
    return "permanent";
  }
  if (typeof obj.message === "string" && PERMANENT_TEXT.test(obj.message)) {
    return "permanent";
  }
  return "transient";
}

export function errorClassReason(cls: ErrorClass): string {
  return cls === "permanent" ? "permanent_error" : "transient_error";
}
