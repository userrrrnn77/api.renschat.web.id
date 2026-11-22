// Place in backend/tests/integration/turnAdmission.test.ts
import { expect, test } from "bun:test";
import mongoose, { Types } from "mongoose";
import { randomUUID } from "node:crypto";
import { TurnReceiptModel } from "../../src/models/TurnReceipt.js";
import { admitTurn } from "../../src/services/chat/turnAdmission.js";

const uri = process.env.P0A_TEST_MONGODB_URI;
test.skipIf(!uri)("one reservation under simultaneous admission; retry finds the winner", async () => {
  const dbName = "p0a_" + randomUUID().replaceAll("-", "");
  const sessionId = new Types.ObjectId();
  const userId = new Types.ObjectId();
  const key = randomUUID();
  const input = { text: "fixture", attachmentIds: [] };
  await mongoose.connect(uri!, { dbName, serverSelectionTimeoutMS: 4000 });
  try {
    await TurnReceiptModel.init();
    let waiters = 0;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    const validate = async () => {
      if (++waiters === 2) release();
      await ready;
    };
    const [first, second] = await Promise.all([
      admitTurn(userId, sessionId, key, input, validate),
      admitTurn(userId, sessionId, key, input, validate),
    ]);
    expect(Number(first.fresh) + Number(second.fresh)).toBe(1);
    expect(first.assistantId.equals(second.assistantId)).toBe(true);
    expect(first.userMessageId.equals(second.userMessageId)).toBe(true);
    expect(await TurnReceiptModel.countDocuments({ sessionId })).toBe(1);
    const readOnlyRetry = async () => { throw new Error("revalidated an existing request"); };
    expect((await admitTurn(userId, sessionId, key, input, readOnlyRetry)).fresh).toBe(false);
    await expect(admitTurn(userId, sessionId, key, { ...input, text: "changed" }, readOnlyRetry))
      .rejects.toMatchObject({ code: "REQUEST_ID_CONFLICT" });
  } finally {
    try {
      await TurnReceiptModel.deleteMany({ sessionId });
    } finally {
      await mongoose.disconnect();
    }
  }
}, 15000);
