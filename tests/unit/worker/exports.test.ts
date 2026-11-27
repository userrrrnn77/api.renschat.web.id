// tests/unit/worker/exports.test.ts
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

describe("worker module exports", () => {
  it("exposes startWorker/stopWorker", async () => {
    const m = await import("../../../src/services/worker/index.js");
    expect(typeof m.startWorker).toBe("function");
    expect(typeof m.stopWorker).toBe("function");
  });

  it("exposes lease helpers with stable identity", async () => {
    const m = await import("../../../src/services/worker/lease.js");
    expect(typeof m.WORKER_ID).toBe("string");
    expect(m.WORKER_ID.length).toBeGreaterThan(0);
    expect(typeof m.claimNextFile).toBe("function");
    expect(m.INGEST_LEASE.ownerField).toBe("ingestLeaseOwner");
    expect(m.EMBED_LEASE.ownerField).toBe("embedLeaseOwner");
  });

  it("SummaryJobModel carries partial-unique sessionId index", async () => {
    const m = await import("../../../src/models/SummaryJob.js");
    expect(m.SummaryJobModel).toBeDefined();
    const indexes = m.SummaryJobModel.schema.indexes();
    const partial = indexes.find(
      ([spec]) => (spec as Record<string, unknown>).sessionId === 1,
    );
    expect(partial).toBeDefined();
    expect((partial?.[1] as { unique?: boolean } | undefined)?.unique).toBe(
      true,
    );
  });
});
