import { describe, expect, it } from "bun:test";
import {
  generateRefreshToken,
  hashRefreshToken,
  signAccessToken,
  verifyAccessToken,
} from "./tokens.js";

describe("refresh token generation", () => {
  it("produces unique tokens", () => {
    const a = generateRefreshToken();
    const b = generateRefreshToken();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThan(20);
  });

  it("hash is deterministic and never equals raw", () => {
    const t = generateRefreshToken();
    const h1 = hashRefreshToken(t);
    const h2 = hashRefreshToken(t);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(t);
    expect(h1).toMatch(/^[a-f0-9]{64}$/);
  });

  it("different tokens produce different hashes", () => {
    const a = generateRefreshToken();
    const b = generateRefreshToken();
    expect(hashRefreshToken(a)).not.toBe(hashRefreshToken(b));
  });
});

describe("access token roundtrip", () => {
  it("carries sub, sid, ver and iat", async () => {
    const token = await signAccessToken(
      "507f1f77bcf86cd799439011",
      "507f1f77bcf86cd799439012",
      3,
    );
    const payload = await verifyAccessToken(token);
    expect(payload.legacy).toBeUndefined();
    if (payload.legacy === true) return;
    expect(payload.sub).toBe("507f1f77bcf86cd799439011");
    expect(payload.sid).toBe("507f1f77bcf86cd799439012");
    expect(payload.ver).toBe(3);
    expect(payload.iat).toBeGreaterThan(0);
  });

  it("rejects tokens signed with a different secret", async () => {
    const { SignJWT } = await import("jose");
    const wrongSecret = new TextEncoder().encode("x".repeat(32));
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("507f1f77bcf86cd799439011")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(wrongSecret);
    await expect(verifyAccessToken(token)).rejects.toBeDefined();
  });
});
