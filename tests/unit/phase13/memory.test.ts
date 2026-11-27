// tests/unit/phase13/memory.test.ts
import { describe, it, expect, beforeAll } from "bun:test";

beforeAll(() => {
  process.env.MONGODB_URI =
    process.env.MONGODB_URI ?? "mongodb://127.0.0.1:27017/renschat_test";
  process.env.JWT_SECRET = process.env.JWT_SECRET ?? "x".repeat(32);
  process.env.R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID ?? "test";
  process.env.R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID ?? "test";
  process.env.R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY ?? "test";
  process.env.R2_BUCKET = process.env.R2_BUCKET ?? "test";
  process.env.NVIDIA_API_KEY = process.env.NVIDIA_API_KEY ?? "test";
  process.env.CLIENT_ORIGIN =
    process.env.CLIENT_ORIGIN ?? "http://localhost:3000";
});

function memNote(overrides: Record<string, unknown> = {}) {
  return {
    id: "n-1",
    topic: "table format",
    text: "prefer tables",
    scope: "user" as const,
    sessionId: null,
    source: "user" as const,
    version: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
    expiresAt: null,
    ...overrides,
  };
}

describe("phase13 selectNotes (latest wins)", () => {
  it("picks latest version of same topic", async () => {
    const { selectNotes } =
      await import("../../../src/services/chat/userMemory.js");
    const now = Date.now();
    const notes = [
      memNote({
        id: "a",
        text: "prefer tables",
        version: 1,
        updatedAt: new Date(now - 5000),
      }),
      memNote({
        id: "b",
        text: "prefer bullets",
        version: 2,
        updatedAt: new Date(now),
      }),
    ];
    const out = selectNotes(notes as never, "format table please");
    expect(out.length).toBe(1);
    expect(out[0].text).toBe("prefer bullets");
    expect(out[0].version).toBe(2);
  });

  it("respects maxChars budget", async () => {
    const { selectNotes } =
      await import("../../../src/services/chat/userMemory.js");
    const notes = Array.from({ length: 10 }, (_, i) =>
      memNote({
        id: `n${i}`,
        topic: `topic ${i}`,
        text: "x".repeat(500),
        updatedAt: new Date(Date.now() - i * 1000),
      }),
    );
    const out = selectNotes(notes as never, "topic", { maxChars: 1200 });
    expect(out.length).toBeLessThanOrEqual(2);
    expect(out.length).toBeGreaterThan(0);
  });

  it("filters expired notes", async () => {
    const { selectNotes } =
      await import("../../../src/services/chat/userMemory.js");
    const notes = [
      memNote({
        id: "x",
        topic: "old",
        expiresAt: new Date(Date.now() - 1000),
      }),
    ];
    const out = selectNotes(notes as never, "old");
    expect(out.length).toBe(0);
  });

  it("leaves legacy SavedNote rows without id usable", async () => {
    const { selectNotes } =
      await import("../../../src/services/chat/userMemory.js");
    const out = selectNotes(
      [{ topic: "table format", text: "prefer bullets" }],
      "format table",
    );
    expect(out.length).toBe(1);
    expect(out[0].id.startsWith("legacy-")).toBe(true);
  });
});

describe("phase13 buildMemoryBlock", () => {
  it("declares latest-wins rule", async () => {
    const { buildMemoryBlock } =
      await import("../../../src/services/chat/userMemory.js");
    const block = buildMemoryBlock([
      {
        id: "a",
        topic: "format",
        text: "bullets",
        updatedAt: new Date(),
        version: 2,
        source: "user",
      },
    ]);
    expect(block).toContain("terbaru mengalahkan");
    expect(block).toContain("[format] bullets");
  });
});

describe("phase13 memoryCache invalidation", () => {
  it("clears entry on invalidateUser", async () => {
    const { getCachedNotes, setCachedNotes, invalidateUser } =
      await import("../../../src/services/chat/memoryCache.js");
    setCachedNotes("u1", [memNote() as never]);
    expect(getCachedNotes("u1")).not.toBeNull();
    invalidateUser("u1");
    expect(getCachedNotes("u1")).toBeNull();
  });

  it("TTL expiry returns null", async () => {
    const { getCachedNotes, setCachedNotes } =
      await import("../../../src/services/chat/memoryCache.js");
    const realNow = Date.now;
    const t0 = realNow();
    setCachedNotes("u-ttl", [memNote() as never]);
    (Date as unknown as { now: () => number }).now = () => t0 + 60_001;
    try {
      expect(getCachedNotes("u-ttl")).toBeNull();
    } finally {
      (Date as unknown as { now: () => number }).now = realNow;
    }
  });
});
