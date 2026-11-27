// src/services/auth/tokens.ts

import crypto from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { env } from "../../config/env.js";

const ALG = "HS256";
const secret = new TextEncoder().encode(env.JWT_SECRET);

export const ACCESS_COOKIE = "genui_session";
export const REFRESH_COOKIE = "genui_refresh";
export const ACCESS_COOKIE_MAX_AGE_MS = env.AUTH_ACCESS_TTL_SECONDS * 1000;
export const REFRESH_COOKIE_MAX_AGE_MS = env.AUTH_REFRESH_TTL_SECONDS * 1000;

export interface AccessPayload {
  sub: string;
  sid: string;
  ver: number;
  iat: number;
  legacy?: false;
}

export interface LegacyAccessPayload {
  sub: string;
  iat: number;
  legacy: true;
}

export type VerifiedAccess = AccessPayload | LegacyAccessPayload;

export async function signAccessToken(
  userId: string,
  sessionId: string,
  version: number,
): Promise<string> {
  return new SignJWT({ sid: sessionId, ver: version })
    .setProtectedHeader({ alg: ALG })
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(`${env.AUTH_ACCESS_TTL_SECONDS}s`)
    .sign(secret);
}

export async function verifyAccessToken(token: string): Promise<VerifiedAccess> {
  const { payload } = await jwtVerify(token, secret, { algorithms: [ALG] });
  if (typeof payload.sub !== "string") throw new Error("Invalid token payload");
  const iat = typeof payload.iat === "number" ? payload.iat * 1000 : 0;
  if (typeof payload.sid === "string" && typeof payload.ver === "number") {
    return { sub: payload.sub, sid: payload.sid, ver: payload.ver, iat };
  }
  return { sub: payload.sub, iat, legacy: true };
}

export function generateRefreshToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashRefreshToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// Alias kompatibilitas nama lama.
export const COOKIE_NAME = ACCESS_COOKIE;
export const COOKIE_MAX_AGE_MS = ACCESS_COOKIE_MAX_AGE_MS;
