// src/services/chat/turnAdmission.ts

import { createHash } from "node:crypto";
import { Types } from "mongoose";
import { TurnReceiptModel } from "../../models/TurnReceipt.js";
import { AppError } from "../../middleware/error.js";
import type { GenerationInput } from "../generation/plan.js";
import { reserveTurnSlot, type TurnSlotHandle } from "./turnSlots.js";

interface TurnInput {
  text: string;
  attachmentIds: string[];
  generation?: GenerationInput;
  deepResearch?: boolean;
  deepThink?: boolean;
  deepDive?: boolean;
}

/**
 * Fingerprint idempotency untuk `admitTurn`. Murni dari input user mentah
 * (text + attachmentIds) dan opsi yang dikirim client. TIDAK boleh
 * memakai hasil inferensi apa pun (mis. tujuan file yang ditebak dari
 * riwayat) — replay requestId yang sama wajib menghasilkan fingerprint
 * yang sama.
 */
export function buildTurnFingerprint(input: TurnInput): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.text,
        input.attachmentIds,
        input.generation ?? null,
        ...(input.deepResearch ? [true] : []),
        ...(input.deepThink ? ["deepThink"] : []),
        ...(input.deepDive ? ["deepDive"] : []),
      ]),
    )
    .digest("hex");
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
  const fingerprint = buildTurnFingerprint(input);

  function replay(record: {
    fingerprint: string;
    assistantId: Types.ObjectId;
    userMessageId: Types.ObjectId;
  }): {
    fresh: false;
    assistantId: Types.ObjectId;
    userMessageId: Types.ObjectId;
    slot?: TurnSlotHandle;
  } {
    if (record.fingerprint !== fingerprint) {
      throw new AppError(
        "REQUEST_ID_CONFLICT",
        409,
        "Request ID already used with different input",
      );
    }
    // Replay memakai slot lama — tidak mengambil slot eksekusi baru.
    return {
      fresh: false,
      assistantId: record.assistantId,
      userMessageId: record.userMessageId,
    };
  }

  const existing = await TurnReceiptModel.findById(key).read("primary").lean();
  if (existing) return replay(existing);

  await validate();

  // Reservasi slot SEBELUM receipt dibuat. Jika ditolak (429), request
  // gagal sebelum SSE dimulai dan sebelum idempotency receipt terpasang.
  const slot = await reserveTurnSlot(userId, key);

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
    return { fresh: true, assistantId, userMessageId, slot };
  } catch (err) {
    await slot.release().catch(() => {});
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

/**
 * Lepas slot untuk admission yang diperoleh dari `admitTurn` fresh.
 * Replay (fresh: false) tidak memiliki slot — aman dipanggil tanpa
 * memeriksa hasil.
 */
export async function releaseAdmittedSlot(
  admission: { fresh: boolean; slot?: TurnSlotHandle | undefined } | undefined,
): Promise<void> {
  if (!admission || !admission.fresh) return;
  if (!admission.slot) return;
  await admission.slot.release().catch(() => {});
}
