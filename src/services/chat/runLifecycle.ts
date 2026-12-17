// src/services/chat/runLifecycle.ts

import { randomUUID } from "node:crypto";
import { Types } from "mongoose";
import type { Block } from "../blocks/schemas.js";
import { TurnReceiptModel, type RunState } from "../../models/TurnReceipt.js";
import type { TurnActivity } from "./turnActivity.js";
import { ACTIVITY_CHECKPOINT_CAP } from "./turnActivityRecovery.js";
import { MessageModel } from "../../models/Message.js";
import { TurnQuestionModel } from "../../models/TurnQuestion.js";
import { AppError } from "../../middleware/error.js";
import { logger } from "../../config/logger.js";
import type { TurnSlotHandle } from "./turnSlots.js";

export function runKey(user: unknown, session: unknown, request: string) {
  return [user, session, request.toLowerCase()].join(":");
}
const lease = () => new Date(Date.now() + 60000);
function transition(state: RunState) {
  return { $set: { state }, $push: { events: { state, at: new Date() } } };
}

export async function requestStop(key: string) {
  const stopped = await TurnReceiptModel.updateOne(
    { _id: key, state: "queued" },
    transition("aborted"),
  );
  if (stopped.modifiedCount) return;
  await TurnReceiptModel.updateOne(
    { _id: key, state: "running" },
    transition("stopping"),
  );
  if (!(await TurnReceiptModel.exists({ _id: key, state: { $exists: true } })))
    throw AppError.notFound();
}

export async function executeOwned<
  T extends { status: "done" | "error" | "aborted" },
>(
  key: string,
  ac: AbortController,
  execute: () => Promise<T>,
  slot?: TurnSlotHandle,
): Promise<T | null> {
  const owner = randomUUID();
  const start = transition("running");
  const claim = await TurnReceiptModel.updateOne(
    { _id: key, state: "queued", leaseUntil: { $gt: new Date() } },
    { ...start, $set: { ...start.$set, owner, leaseUntil: lease() } },
  );
  if (!claim.modifiedCount) return null;
  const deadline = setTimeout(() => ac.abort(), 30 * 60 * 1000);
  deadline.unref?.();
  let active = true;
  let heartbeat: Promise<void> | undefined;
  const renew = async () => {
    try {
      const run = await TurnReceiptModel.findOneAndUpdate(
        {
          _id: key,
          owner,
          state: { $in: ["running", "stopping"] },
          leaseUntil: { $gt: new Date() },
        },
        { $set: { leaseUntil: lease() } },
        { returnDocument: "after" },
      )
        .select("state")
        .lean();
      if (active && (!run || run.state === "stopping")) ac.abort();
    } catch (err) {
      if (active) ac.abort();
      logger.warn({ owner }, "run heartbeat unavailable");
    }
    if (slot) {
      try {
        await slot.renew();
      } catch (err) {
        logger.warn({ err }, "slot renew failed during turn");
      }
    }
  };
  const timer = setInterval(() => {
    if (!heartbeat)
      heartbeat = renew().finally(() => {
        heartbeat = undefined;
      });
  }, 1500);
  timer.unref?.();
  let state: RunState = "error";
  try {
    const result = await execute();
    state = result.status;
    return result;
  } finally {
    active = false;
    clearInterval(timer);
    clearTimeout(deadline);
    await heartbeat;
    if (slot) {
      await slot.release().catch((err) => {
        logger.warn({ err }, "slot release failed");
      });
    }
    // A completed result remains completed if cancellation arrived too late.
    await TurnReceiptModel.updateOne(
      { _id: key, owner, state: { $in: ["running", "stopping"] } },
      transition(state === "error" && ac.signal.aborted ? "aborted" : state),
    );
  }
}

/**
 * Fase 2 — simpan event SSE apa adanya ke `events` receipt. Urutan array
 * = urutan `seq` saat replay (`readRun` memberi `seq = index + 1`).
 * Tanpa guard state agar `message.end` yang dikirim setelah `executeOwned`
 * menandai receipt terminal tetap tercatat. Key mencakup requestId, jadi
 * tidak ada polusi lintas-turn.
 */
export async function appendTurnEvent(
  key: string,
  assistantId: string,
  type: string,
  payload: unknown,
): Promise<void> {
  await TurnReceiptModel.updateOne(
    { _id: key, assistantId },
    { $push: { events: { type, payload, at: new Date() } } },
  );
}

export async function appendResearchProgress(
  key: string,
  assistantId: string,
  payload: unknown,
): Promise<void> {
  await appendTurnEvent(key, assistantId, "research.progress", payload);
}

/**
 * Phase 2 — simpan blok ke `Message` per `block.end` dengan
 * `status: "streaming"` agar crash/interrupt di tengah turn tidak
 * menghapus blok yang sudah tampil. Upsert dipakai supaya
 * `saveAssistantMessage` di coordinator (juga upsert) tidak menabrak
 * duplicate `_id`. Menulis `blocks`/`status` via `$set` dan
 * `sessionId`/`userId`/`role` via `$setOnInsert`. Idempoten: snapshot
 * terbaru selalu menang, karena pemanggil (streamTurn) meng-chain
 * tulisan secara berurutan.
 */
export async function saveStreamingBlocks(
  key: string,
  assistantId: Types.ObjectId,
  sessionId: Types.ObjectId,
  userId: Types.ObjectId,
  blocks: Block[],
): Promise<void> {
  if (blocks.length === 0) return;
  try {
    await MessageModel.updateOne(
      { _id: assistantId },
      {
        $set: { blocks, status: "streaming" },
        $setOnInsert: {
          sessionId,
          userId,
          role: "assistant",
          attachmentIds: [],
          summarized: false,
          tokenEstimate: 0,
        },
      },
      { upsert: true },
    );
  } catch (err) {
    // Jangan pernah menggagalkan stream karena checkpoint gagal tulis.
    // `saveAssistantMessage` di akhir turn tetap menulis blok final.
    logger.warn(
      { err, key, assistantId: String(assistantId) },
      "could not persist streaming blocks",
    );
  }
}

/**
 * Phase 2 — simpan checkpoint activity terbatas pada receipt.
 * Tidak menulis ke `events`. Guard state mencegah write lama menghidupkan
 * spinner setelah receipt terminal; flush terminal dilakukan sebelum
 * `executeOwned` menandai receipt selesai.
 */
export async function saveTurnActivity(
  key: string,
  assistantId: string,
  activity: TurnActivity[],
): Promise<void> {
  await TurnReceiptModel.updateOne(
    { _id: key, assistantId, state: { $in: ["running", "stopping"] } },
    { $set: { activity: activity.slice(0, ACTIVITY_CHECKPOINT_CAP) } },
  );
}

export async function readRun(key: string) {
  let row = await TurnReceiptModel.findById(key).read("primary").lean();
  if (!row?.state) throw AppError.notFound();
  if (
    ["queued", "running", "stopping", "interrupted"].includes(row.state) &&
    row.leaseUntil &&
    row.leaseUntil.getTime() <= Date.now()
  ) {
    const saved = await MessageModel.findOne({
      _id: row.assistantId,
      sessionId: row.sessionId,
      role: "assistant",
    })
      .select("status")
      .read("primary")
      .lean();
    const status = saved?.status;
    const next =
      status === "done" || status === "aborted" || status === "error"
        ? status
        : "interrupted";
    if (row.state !== next) {
      await TurnReceiptModel.updateOne(
        { _id: key, state: row.state, leaseUntil: row.leaseUntil },
        transition(next),
      );
      row = await TurnReceiptModel.findById(key).read("primary").lean();
      if (!row?.state) throw AppError.notFound();
    }
  }
  const state = row.state;
  const question =
    state === "running"
      ? await TurnQuestionModel.findOne({
          sessionId: String(row.sessionId),
          messageId: String(row.assistantId),
          state: "waiting",
          expiresAt: { $gt: new Date() },
        })
          .select("_id question multi options expiresAt")
          .lean()
      : null;
  const terminalActivityState =
    state === "done"
      ? ("done" as const)
      : state === "aborted" || state === "interrupted"
        ? ("stopped" as const)
        : state === "error"
          ? ("failed" as const)
          : undefined;

  const activity = row.activity?.map((entry) =>
    terminalActivityState && entry.state === "running"
      ? { ...entry, state: terminalActivityState }
      : entry,
  );

  return {
    state,
    messageId: String(row.assistantId),
    assistantId: String(row.assistantId),
    userMessageId: String(row.userMessageId),
    ...(activity !== undefined ? { activity } : {}),
    researchProgress: (row.events ?? []).slice().reverse().find((event) => event.type === "research.progress")?.payload,
    events: (row.events ?? []).map((e, i) => ({
      seq: i + 1,
      state: e.state,
      ...(e.type ? { type: e.type, payload: e.payload } : {}),
      at: e.at,
    })),
    question: question
      ? {
          questionId: question._id,
          question: question.question,
          multi: question.multi,
          options: question.options.map((o) => ({
            label: o.label ?? "",
            value: o.value,
          })),
          expiresAt: question.expiresAt,
        }
      : null,
  };
}
