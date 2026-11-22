// src/services/chat/turnAdmission.ts

import { createHash } from "node:crypto";
import { Types } from "mongoose";
import { TurnReceiptModel } from "../../models/TurnReceipt.js";
import { AppError } from "../../middleware/error.js";
import type { GenerationInput } from "../generation/plan.js";

interface TurnInput {
  text: string;
  attachmentIds: string[];
  generation?: GenerationInput;
}

export async function admitTurn(
  userId: Types.ObjectId,
  sessionId: Types.ObjectId,
  requestId: string,
  input: TurnInput,
  validate: () => Promise<void>,
  detachable = false,
) {
  const key = [userId, sessionId, requestId.toLowerCase()].join(":");
  // generation sudah melalui parsing schema Zod di HTTP boundary.
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        input.text,
        input.attachmentIds,
        input.generation ?? null,
      ]),
    )
    .digest("hex");

  function replay(record: {
    fingerprint: string;
    assistantId: Types.ObjectId;
    userMessageId: Types.ObjectId;
  }) {
    if (record.fingerprint !== fingerprint) {
      throw new AppError(
        "REQUEST_ID_CONFLICT",
        409,
        "Request ID already used with different input",
      );
    }
    return {
      fresh: false,
      assistantId: record.assistantId,
      userMessageId: record.userMessageId,
    };
  }

  const existing = await TurnReceiptModel.findById(key).read("primary").lean();
  if (existing) return replay(existing);

  await validate();
  const assistantId = new Types.ObjectId();
  const userMessageId = new Types.ObjectId();
  try {
    await TurnReceiptModel.create({
      _id: key,
      fingerprint,
      sessionId,
      assistantId,
      userMessageId,
      ...(detachable
        ? {
            state: "queued",
            leaseUntil: new Date(Date.now() + 60000),
            events: [{ state: "queued", at: new Date() }],
          }
        : {}),
    });
    return { fresh: true, assistantId, userMessageId };
  } catch (err) {
    if (
      !err ||
      typeof err !== "object" ||
      !("code" in err) ||
      err.code !== 11000
    )
      throw err;
    const winner = await TurnReceiptModel.findById(key).read("primary").lean();
    if (!winner) throw err;
    return replay(winner);
  }
}
