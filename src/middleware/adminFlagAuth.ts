import { timingSafeEqual } from "node:crypto";

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export function isAdminFlagTokenUsable(
  adminToken: string | undefined,
  metricsToken: string | undefined,
): boolean {
  return (
    typeof adminToken === "string" &&
    adminToken.length > 0 &&
    adminToken !== metricsToken
  );
}

export function isValidAdminFlagToken(
  provided: string,
  adminToken: string | undefined,
  metricsToken: string | undefined,
): boolean {
  if (!adminToken || adminToken.length === 0) return false;
  if (metricsToken !== undefined && adminToken === metricsToken) return false;
  if (!provided) return false;
  return safeEqual(provided, adminToken);
}
