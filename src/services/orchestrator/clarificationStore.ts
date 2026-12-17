// src/services/orchestrator/clarificationStore.ts
import type { ClarificationQuestion } from "./clarification.js";
import { TurnQuestionModel } from "../../models/TurnQuestion.js";
import { setTimeout as delay } from "node:timers/promises";

export class ClarificationTimeoutError extends Error {
  constructor() {
    super("clarification timeout");
    this.name = "ClarificationTimeoutError";
  }
}

export class ClarificationAbortedError extends Error {
  constructor() {
    super("clarification aborted");
    this.name = "ClarificationAbortedError";
  }
}

interface QuestionOwner {
  sessionId: string;
  userId: string;
  messageId: string;
}

export async function createPending(
  p: QuestionOwner & { question: ClarificationQuestion },
  timeoutMs: number,
) {
  const questionId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + timeoutMs);
  await TurnQuestionModel.create({
    _id: questionId,
    sessionId: p.sessionId,
    userId: p.userId,
    messageId: p.messageId,
    ...p.question,
    state: "waiting",
    expiresAt,
    purgeAt: new Date(expiresAt.getTime() + 86400000),
  });

  async function wait(signal: AbortSignal): Promise<string[]> {
    const filter = {
      _id: questionId,
      sessionId: p.sessionId,
      userId: p.userId,
    };
    try {
      while (!signal.aborted) {
        const record = await TurnQuestionModel.findOne(filter)
          .read("primary")
          .lean();
        if (signal.aborted) break;
        if (record?.state === "answered" && record.answer?.length)
          return record.answer;
        if (!record || record.state === "aborted")
          throw new ClarificationAbortedError();
        const remaining = expiresAt.getTime() - Date.now();
        if (remaining <= 0) {
          await TurnQuestionModel.updateOne(
            { ...filter, state: "waiting" },
            { $set: { state: "aborted" } },
          );
          throw new ClarificationTimeoutError();
        }
        await delay(Math.min(750, remaining), undefined, { signal });
      }
    } catch (err) {
      if (!signal.aborted) throw err;
    }
    await TurnQuestionModel.updateOne(
      { ...filter, state: "waiting" },
      { $set: { state: "aborted" } },
    );
    throw new ClarificationAbortedError();
  }
  return { questionId, wait };
}

export type ResolveResult =
  | "ok"
  | "not_found"
  | "forbidden"
  | "already_answered"
  | "invalid_answer";

export async function resolvePending(p: {
  questionId: string;
  sessionId: string;
  userId: string;
  answer: string[];
}): Promise<ResolveResult> {
  const filter = {
    _id: p.questionId,
    sessionId: p.sessionId,
    userId: p.userId,
  };
  const record = await TurnQuestionModel.findOne(filter).read("primary").lean();
  if (!record) return "not_found";
  const answers = p.answer.map((v) => v.trim());
  if (
    !answers.length ||
    (!record.multi && answers.length !== 1) ||
    answers.some((v) => !v) ||
    new Set(answers).size !== answers.length
  )
    return "invalid_answer";
  const sameAnswer = (stored?: string[] | null) =>
    stored?.length === answers.length &&
    answers.every((value) => stored.includes(value));
  if (record.state === "answered")
    return sameAnswer(record.answer) ? "ok" : "already_answered";
  const result = await TurnQuestionModel.updateOne(
    { ...filter, state: "waiting", expiresAt: { $gt: new Date() } },
    { $set: { state: "answered", answer: answers } },
  );
  if (result.modifiedCount === 1) return "ok";
  const latest = await TurnQuestionModel.findOne(filter).read("primary").lean();
  if (latest?.state === "answered")
    return sameAnswer(latest.answer) ? "ok" : "already_answered";
  return "not_found";
}
