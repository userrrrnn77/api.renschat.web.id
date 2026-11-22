// backend/tests/integration/fr03Clarification.test.ts
import { expect, test } from "bun:test";
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import {
  createPending,
  resolvePending,
  ClarificationTimeoutError,
} from "../../src/services/orchestrator/clarificationStore.js";
import { TurnQuestionModel } from "../../src/models/TurnQuestion.js";

const uri = process.env.P0A_TEST_MONGODB_URI;
test.skipIf(!uri)(
  "a stored question accepts one decision, supports an identical replay, and rejects a late answer",
  async () => {
    const dbName = "fr03_" + randomUUID().replaceAll("-", "");
    await mongoose.connect(uri!, { dbName, serverSelectionTimeoutMS: 4000 });
    try {
      await TurnQuestionModel.init();
      const owner = {
        sessionId: randomUUID(),
        userId: randomUUID(),
        messageId: randomUUID(),
      };
      const spec = {
        ...owner,
        question: {
          question: "Pilih format",
          multi: false,
          options: [{ label: "A" }, { label: "B" }],
        },
      };
      const q = await createPending(spec, 15000);
      const answer = { ...owner, questionId: q.questionId, answer: ["A"] };
      expect(await resolvePending({ ...answer, userId: randomUUID() })).toBe(
        "not_found",
      );
      expect(await resolvePending({ ...answer, answer: ["A", "B"] })).toBe(
        "invalid_answer",
      );
      const results = await Promise.all([
        resolvePending(answer),
        resolvePending(answer),
      ]);
      expect(results).toEqual(["ok", "ok"]);
      expect(await resolvePending({ ...answer, answer: ["B"] })).toBe(
        "already_answered",
      );
      expect(await q.wait(new AbortController().signal)).toEqual(["A"]);
      const expired = await createPending(spec, 15000);
      await TurnQuestionModel.updateOne(
        { _id: expired.questionId },
        { $set: { expiresAt: new Date(0) } },
      );
      expect(
        await resolvePending({ ...answer, questionId: expired.questionId }),
      ).toBe("not_found");
      const q2 = await createPending(spec, 0);
      await expect(
        q2.wait(new AbortController().signal),
      ).rejects.toBeInstanceOf(ClarificationTimeoutError);
    } finally {
      try {
        await TurnQuestionModel.collection.drop();
      } finally {
        await mongoose.disconnect();
      }
    }
  },
  20000,
);
