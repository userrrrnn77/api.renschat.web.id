import { test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import mongoose, { Types } from "mongoose";
import { TurnReceiptModel } from "../../src/models/TurnReceipt.js";
import {
  executeOwned,
  readRun,
  requestStop,
} from "../../src/services/chat/runLifecycle.js";

const uri = process.env.P0A_TEST_MONGODB_URI;
test.skipIf(!uri)(
  "only one run executes and stop persists through reconnect",
  async () => {
    const dbName = "fr07_" + randomUUID().replaceAll("-", "");
    await mongoose.connect(uri!, { dbName, serverSelectionTimeoutMS: 4000 });
    const key = randomUUID();
    try {
      await TurnReceiptModel.create({
        _id: key,
        sessionId: new Types.ObjectId(),
        assistantId: new Types.ObjectId(),
        userMessageId: new Types.ObjectId(),
        fingerprint: "integration",
        state: "queued",
        leaseUntil: new Date(Date.now() + 60000),
        events: [{ state: "queued", at: new Date() }],
      });
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      let executions = 0;
      const worker = () => {
        const ac = new AbortController();
        return executeOwned(key, ac, async () => {
          executions++;
          started();
          await new Promise<void>((resolve) =>
            ac.signal.addEventListener("abort", () => resolve(), {
              once: true,
            }),
          );
          return { status: "aborted" as const };
        });
      };
      const workers = Promise.all([worker(), worker()]);
      await ready;
      await requestStop(key);
      await workers;
      expect(executions).toBe(1);
      const run = await readRun(key);
      expect(run.state).toBe("aborted");
      expect(run.events.map((e) => e.state)).toEqual([
        "queued",
        "running",
        "stopping",
        "aborted",
      ]);
    } finally {
      try {
        await mongoose.connection.dropDatabase();
      } finally {
        await mongoose.disconnect();
      }
    }
  },
  15000,
);
