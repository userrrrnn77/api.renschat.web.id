// src/controllers/messagesController.ts
import type { Request, Response } from "express";
import { z } from "zod";
import { Types } from "mongoose";
import { SessionModel } from "../models/Session.js";
import { MessageModel } from "../models/Message.js";
import { FileDocModel } from "../models/FileDoc.js";
import { AppError } from "../middleware/error.js";
import { getUserId } from "../middleware/auth.js";
import { parseObjectIdParam as parseSessionId } from "../utils/params.js";
import {
  setupSseHeaders,
  createSseSender,
  startPing,
} from "../services/chat/sse.js";
import { estimateTokens } from "../services/chat/contextBuilder.js";
import { GenerationInputSchema } from "@services/generation/plan.js";
import { logger } from "../config/logger.js";
import {
  registerStream,
  unregisterStream,
} from "../services/chat/activeStreams.js";
import { runTurn } from "../services/orchestrator/coordinator.js";
import { RunTurnResult } from "@services/orchestrator/types.js";
import {
  resolvePending,
  type ResolveResult,
} from "../services/orchestrator/clarificationStore.js";
import type { Block } from "@services/blocks/schemas.js";
import {
  appendTurnEvent,
  runKey,
  executeOwned,
  requestStop,
  readRun,
  saveStreamingBlocks,
  saveTurnActivity,
} from "../services/chat/runLifecycle.js";
import type { TurnActivity } from "../services/chat/turnActivity.js";
import { createActivityCheckpoint } from "../services/chat/turnActivityRecovery.js";
import { withReservedSlot } from "../services/chat/turnSlots.js";
import { admitTurn } from "../services/chat/turnAdmission.js";
import { MessageFeedbackModel } from "../models/MessageFeedback.js";
import { MessageRegenerateEventModel } from "../models/MessageRegenerateEvent.js";
// Phase 3 — bootstrap workspace dipindah ke dispatch tool workspace.

export function shouldRejectEmptyText(
  text: string,
  attachmentIds: readonly string[],
): boolean {
  return !text.trim() && attachmentIds.length === 0;
}

export const PostMessageBody = z.object({
  requestId: z.uuid().optional(),
  detachable: z.boolean().optional(),
  text: z.string().max(100_000).default(""),
  attachmentIds: z.array(z.string()).optional(),
  generation: GenerationInputSchema.optional(),
  /** Phase 3: aktifkan DeepSearch untuk turn ini. Default off. */
  deepResearch: z.boolean().optional(),
  deepThink: z.boolean().optional(),
  /** Phase 3: aktifkan DeepDive untuk turn ini. Default off. */
  deepDive: z.boolean().optional(),
  /** Phase 4: jika diset, user message ini di-update dan semua pesan
   * setelahnya dihapus sebelum turn baru dijalankan. */
  editOfMessageId: z.string().optional(),
});

const RegenerateBody = z.object({
  generation: GenerationInputSchema.optional(),
  /** Phase 3: paksa DeepSearch untuk regenerate ini. */
  deepResearch: z.boolean().optional(),
  deepThink: z.boolean().optional(),
  /** Phase 3: paksa DeepDive untuk regenerate ini. */
  deepDive: z.boolean().optional(),
});

const RespondBody = z.object({
  questionId: z.string().min(1).max(128),
  answer: z.array(z.string().min(1).max(2000)).min(1).max(6),
});

type FinalStatus = "done" | "aborted" | "error";

interface StreamTurnParams {
  runKey?: string;
  assistantId?: Types.ObjectId;
  res: Response;
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  userMessageId: Types.ObjectId;
  text: string;
  attachmentIds: string[];
  generation?: z.infer<typeof GenerationInputSchema>;
  deepResearch?: boolean;
  deepThink?: boolean;
  deepDive?: boolean;
}

/**
 * Setup SSE + jalankan runTurn + kirim event error / message.end.
 * Dipakai oleh tiga flow: new message, edit, dan regenerate.
 * Tidak pernah throw setelah SSE headers terkirim — semua error
 * dikirim lewat event `error`.
 *
 * Phase 2 — diekspor agar integration test bisa memverifikasi byte SSE
 * tanpa harus boot Express+Mongo. Kontrak publik (message.start → error
 * (opsional) → message.end sekali) tidak berubah.
 */
export async function streamTurn(
  params: StreamTurnParams,
): Promise<FinalStatus | undefined> {
  const streamTurnStartedAt = performance.now();
  const {
    res,
    userId,
    sessionId,
    userMessageId,
    text,
    attachmentIds,
    generation,
    deepResearch,
    deepThink,
    deepDive,
  } = params;

  const traceId =
    typeof res.locals.traceId === "string" ? res.locals.traceId : undefined;
  setupSseHeaders(res);
  const sse = createSseSender(res);
  const ping = startPing(sse);

  const ac = new AbortController();
  registerStream(ac);

  let clientDisconnected = false;
  const onClose = (): void => {
    if (res.writableEnded) return;
    if (ac.signal.aborted) return;
    clientDisconnected = true;
    logger.info(
      { sessionId: sessionId.toString() },
      params.runKey
        ? "subscriber disconnected"
        : "client disconnected; aborting stream",
    );
    clearInterval(ping);
    if (!params.runKey) ac.abort();
  };
  res.on("close", onClose);

  const assistantId = params.assistantId ?? new Types.ObjectId();
  sse.setMessageId?.(assistantId.toString());
  const receipt = params.runKey;
  const activityCheckpoint = receipt
    ? createActivityCheckpoint(receipt, {
        save: (key, activity) =>
          saveTurnActivity(key, String(assistantId), activity),
      })
    : undefined;
  let terminalEventSent = false;
  // Phase 7b — `writes` dan `liveSeqRef` dipakai bersama oleh `sendEnd`
  // dan `sseSend` (callback runTurn) agar `id: <seq>` di frame live
  // konsisten dengan urutan `appendTurnEvent` pada receipt yang sama.
  let writes: Promise<void> = Promise.resolve();
  const liveSeqRef = { current: 0 };
  const sendEnd = (
    status: FinalStatus,
    usage: RunTurnResult["usage"] | null,
    truncated = false,
    webSources?: RunTurnResult["webSources"],
    limitReason?: RunTurnResult["limitReason"],
  ): void => {
    if (terminalEventSent) return;
    terminalEventSent = true;
    const payload = {
      messageId: assistantId.toString(),
      status,
      usage: usage ?? null,
      ...(truncated ? { truncated: true } : {}),
      ...(limitReason ? { limitReason } : {}),
      ...(webSources !== undefined && webSources.length > 0
        ? { webSources }
        : {}),
    };
    // Fase 2 — catat message.end ke event log agar replay memuatnya.
    // Fire-and-forget: SSE live tidak boleh menunggu DB tulis. `readRun`
    // tetap memberi `state` terminal walau event ini belum persisten saat
    // klien reconnect (recovery pakai `getTurn`).
    if (receipt) {
      liveSeqRef.current += 1;
      const seq = liveSeqRef.current;
      writes = writes
        .then(() =>
          appendTurnEvent(receipt, String(assistantId), "message.end", payload),
        )
        .catch((err) =>
          logger.warn({ err }, "could not persist message.end event"),
        );
      sse.send("message.end", payload, seq);
    } else {
      sse.send("message.end", payload);
    }
  };

  try {
    sse.send("message.start", {
      messageId: assistantId.toString(),
      userMessageId: userMessageId.toString(),
      sessionId: sessionId.toString(),
    });
    const messageStartSentAt = performance.now();

    let result: RunTurnResult;
    let firstBlockSentAt: number | null = null;
    let firstDeltaSentAt: number | null = null;
    try {
      let runStatus: FinalStatus | undefined;
      // Phase 2 — buffer blok publik per `index` supaya setiap
      // `block.end` bisa dipersist ke `Message` sebagai checkpoint
      // `status: "streaming"`. Indeks sparse (blok belum selesai) tetap
      // disimpan sesuai urutan emisi; blok yang belum di-end tidak ikut
      // ditulis ke DB.
      const streamingBlocksByIdx = new Map<number, Block>();
      // Phase 3 — tidak ada bootstrap workspace di sini; chat biasa
      // (mis. "halo") tidak boleh membuat/memulai operasi workspace.

      const execute = async () => {
        try {
          const result = await runTurn({
            userId,
            sessionId,
            messageId: assistantId,
            userMessageId,
            text,
            attachmentIds,
            ...(generation !== undefined ? { generation } : {}),
            ...(traceId !== undefined ? { traceId } : {}),
            ...(deepThink ? { deepThink: true } : {}),
            ...(deepResearch ? { deepResearch: true } : {}),
            ...(deepDive ? { deepDive: true } : {}),
            sseSend: (event, data) => {
              if (
                firstBlockSentAt === null &&
                (event === "block.start" ||
                  event === "block.delta" ||
                  event === "block.end")
              ) {
                firstBlockSentAt = performance.now();
              }
              if (firstDeltaSentAt === null && event === "block.delta") {
                firstDeltaSentAt = performance.now();
              }
              if (event === "activity.upsert" && activityCheckpoint) {
                activityCheckpoint.record(data as TurnActivity);
                writes = writes
                  .then(() => activityCheckpoint.flush())
                  .catch((err) => {
                    logger.warn(
                      { err },
                      "could not persist activity checkpoint",
                    );
                  });
              }
              if (event === "block.end" && receipt) {
                // Phase 2 — checkpoint blok publik per `block.end`.
                // Snapshot diurutkan berdasarkan `index`, jadi blok
                // yang sudah di-emit tetap tersimpan walau proses mati
                // sebelum agent loop selesai. `saveAssistantMessage`
                // pada akhir turn memakai upsert sehingga menimpa
                // snapshot ini dengan status final.
                const be = data as { index?: number; block?: Block };
                if (typeof be.index === "number" && be.block) {
                  streamingBlocksByIdx.set(be.index, be.block);
                  const snapshot = [...streamingBlocksByIdx.entries()]
                    .sort(([a], [b]) => a - b)
                    .map(([, block]) => block);
                  writes = writes
                    .then(() =>
                      saveStreamingBlocks(
                        receipt,
                        assistantId,
                        sessionId,
                        userId,
                        snapshot,
                      ),
                    )
                    .catch((err) => {
                      logger.warn(
                        { err },
                        "could not persist streaming blocks",
                      );
                    });
                }
              }
              // Fase 2 — log SEMUA event SSE apa adanya (block.start,
              // block.delta, block.end, tool.*, status, webSources,
              // research.progress, sources, thinking.*, activity.upsert,
              // media.progress, title, error, clarification.*). Di-chain
              // pada `writes` agar urutan array = urutan emission = `seq`.
              if (receipt) {
                liveSeqRef.current += 1;
                const seq = liveSeqRef.current;
                writes = writes
                  .then(() =>
                    appendTurnEvent(receipt, String(assistantId), event, data),
                  )
                  .catch((err) =>
                    logger.warn({ err, event }, "could not persist turn event"),
                  );
                sse.send(event, data, seq);
              } else {
                sse.send(event, data);
              }
            },
            signal: ac.signal,
          });
          runStatus = result.status;
          return result;
        } finally {
          if (activityCheckpoint) {
            const closeState =
              runStatus === "done"
                ? "done"
                : runStatus === "aborted" || ac.signal.aborted
                  ? "stopped"
                  : "failed";
            activityCheckpoint.closeAll(closeState);
            writes = writes
              .then(() => activityCheckpoint.flush())
              .catch((err) => {
                logger.warn(
                  { err },
                  "could not flush terminal activity checkpoint",
                );
              });
          }
          // Flush terminal activity SEBELUM executeOwned menandai receipt
          // selesai. Checkpoint gagal tidak menggagalkan jawaban.
          await writes;
        }
      };
      const owned = params.runKey
        ? await executeOwned(params.runKey, ac, execute)
        : await execute();
      if (!owned) {
        sendEnd("aborted", null);
        return "aborted";
      }
      result = owned;
    } catch (err) {
      logger.error({ err }, "runTurn threw unexpectedly");
      if (!clientDisconnected && !ac.signal.aborted) {
        sse.send("error", {
          code: err instanceof AppError ? err.code : "INTERNAL",
          message:
            err instanceof AppError ? err.message : "Jawaban gagal diproses.",
        });
      }
      const failStatus: FinalStatus = ac.signal.aborted ? "aborted" : "error";
      sendEnd(failStatus, null);
      return failStatus;
    }

    // Fallback emit: coordinator bisa mengembalikan `blocks` tanpa
    // men-stream-nya (mis. mock di integration test, atau jalur
    // non-streaming di masa depan). Di produksi `runTurn` selalu
    // men-stream via `sseSend` → `firstBlockSentAt` sudah terisi dan
    // blok tidak dikirim ganda.
    if (
      firstBlockSentAt === null &&
      result.blocks.length > 0 &&
      !clientDisconnected &&
      !ac.signal.aborted
    ) {
      firstBlockSentAt = performance.now();
      result.blocks.forEach((block, index) => {
        sse.send("block.start", { index, block });
        sse.send("block.end", { index, block });
      });
    }

    if (result.error && !clientDisconnected && !ac.signal.aborted) {
      sse.send("error", {
        code: result.errorCode ?? "STREAM_ERROR",
        // Phase 7 — teruskan pesan spesifik yang sudah dibentuk
        // coordinator/agentLoop (mis. OUTPUT_TRUNCATED,
        // MEDIA_TOOL_NOT_EXECUTED). Jangan menelan semuanya menjadi
        // "Jawaban gagal diproses."
        message: result.error,
      });
    }

    // Phase 2 — telemetri turn-level, tanpa isi prompt. Metrik safety
    // dipisah dari `modelCalls` (perhitungan model utama di agentLoop)
    // agar pemanggilan safety tidak tampak seperti "tidak ada aktivitas
    // model sama sekali". `safetyCompleteMs` memakai performance.now()
    // absolut dari coordinator (origin sama).
    logger.info(
      {
        metric: "stream.timeline.v1",
        messageId: assistantId.toString(),
        sessionId: sessionId.toString(),
        messageStartMs: Math.round(messageStartSentAt - streamTurnStartedAt),
        ...(result.safety
          ? {
              safetyCompleteMs: Math.round(
                result.safety.completedAtPerfMs - streamTurnStartedAt,
              ),
              safetyDurationMs: result.safety.durationMs,
              safetyReasonCode: result.safety.reasonCode,
              safetyAllowed: result.safety.allowed,
            }
          : {}),
        firstBlockMs:
          firstBlockSentAt !== null
            ? Math.round(firstBlockSentAt - streamTurnStartedAt)
            : null,
        firstDeltaMs:
          firstDeltaSentAt !== null
            ? Math.round(firstDeltaSentAt - streamTurnStartedAt)
            : null,
        totalMs: Math.round(performance.now() - streamTurnStartedAt),
        outcome: result.status,
        errorCode: result.errorCode ?? null,
      },
      "stream timeline",
    );

    sendEnd(
      result.status,
      result.usage ?? null,
      result.truncated,
      result.webSources,
      result.limitReason,
    );
    return result.status;
  } catch (err) {
    logger.error({ err }, "streamTurn error after SSE start");
    if (!clientDisconnected && !ac.signal.aborted) {
      sse.send("error", {
        code: err instanceof AppError ? err.code : "INTERNAL",
        message:
          err instanceof AppError ? err.message : "Jawaban gagal diproses.",
      });
    }
    const outerStatus: FinalStatus = ac.signal.aborted ? "aborted" : "error";
    sendEnd(outerStatus, null);
    return outerStatus;
  } finally {
    unregisterStream(ac);
    clearInterval(ping);
    res.off("close", onClose);
    if (!res.writableEnded) res.end();
  }
}

export async function validateAttachments(
  rawIds: string[],
  sessionId: Types.ObjectId,
  userId: Types.ObjectId,
): Promise<string[]> {
  const validIds = rawIds.filter((id) => /^[a-f0-9]{24}$/i.test(id));
  if (validIds.length !== rawIds.length) {
    throw AppError.badRequest("Some attachmentIds are invalid");
  }
  const attachmentIds = [...new Set(validIds)];
  if (attachmentIds.length > 0) {
    const found = await FileDocModel.find({
      _id: { $in: attachmentIds },
      userId,
      sessionId,
    })
      .select({ _id: 1 })
      .lean();
    if (found.length !== attachmentIds.length) {
      throw AppError.badRequest("Some attachments not found in this session");
    }
  }
  return attachmentIds;
}

/**
 * Reset session summary jika message penanda summary sudah terhapus
 * (terjadi saat edit/regenerate men-truncate history). Jika message
 * penanda masih ada, berarti ia berada sebelum cutoff → summary valid.
 */
async function maybeResetSummaryIfTruncated(
  sessionId: Types.ObjectId,
  summaryUpToMessageId: Types.ObjectId | null | undefined,
): Promise<void> {
  if (!summaryUpToMessageId) return;
  const exists = await MessageModel.exists({ _id: summaryUpToMessageId });
  if (!exists) {
    await SessionModel.updateOne(
      { _id: sessionId },
      { $set: { summary: "", summaryUpToMessageId: null } },
    );
  }
}

export async function postMessage(req: Request, res: Response): Promise<void> {
  const sessionId = parseSessionId(req.params.id);
  // §7.8: nilai generation tak dikenal → 400 INVALID_PARAMS.
  const parsedBody = PostMessageBody.safeParse(req.body);
  if (!parsedBody.success) {
    throw AppError.invalidParams("Body tidak valid", {
      issues: z.treeifyError(parsedBody.error),
    });
  }
  const body = parsedBody.data;
  const userId = getUserId(res);

  const session = await SessionModel.findOne({ _id: sessionId, userId }).lean();
  if (!session) throw AppError.notFound();

  if (body.requestId && body.editOfMessageId) {
    throw AppError.badRequest("requestId is only supported for new messages");
  }

  const attachmentIds = body.attachmentIds ?? [];
  // Izinkan text kosong hanya bila ada attachment valid; tolak whitespace
  // saja tanpa attachment.
  if (shouldRejectEmptyText(body.text, attachmentIds)) {
    throw AppError.badRequest("Text or attachment required");
  }
  const validate = async (): Promise<void> => {
    await validateAttachments(attachmentIds, session._id, userId);
  };
  const admission = body.requestId
    ? await admitTurn(
        userId,
        session._id,
        body.requestId,
        {
          text: body.text,
          attachmentIds,
          ...(body.deepThink ? { deepThink: true } : {}),
          ...(body.deepResearch ? { deepResearch: true } : {}),
          ...(body.deepDive ? { deepDive: true } : {}),
          ...(body.generation !== undefined
            ? { generation: body.generation }
            : {}),
        },
        validate,
        body.detachable === true,
      )
    : undefined;

  if (admission && !admission.fresh) {
    // Recovery: bila user message sudah persisten (crash sesudah persist
    // sebelum publish), publikasikan sesi prep agar muncul di list.
    const persisted = await MessageModel.exists({
      _id: admission.userMessageId,
      sessionId: session._id,
    });
    if (persisted) {
      await SessionModel.updateOne(
        { _id: session._id, firstRequestId: { $ne: null }, publishedAt: null },
        { $set: { publishedAt: new Date() } },
      );
    }
    res.status(202).json({
      requestId: body.requestId,
      sessionId: String(session._id),
      userMessageId: String(admission.userMessageId),
      messageId: String(admission.assistantId),
    });
    return;
  }
  if (!admission) await validate();

  const processMessage = async () => {
    let userMsgId: Types.ObjectId;

    if (body.editOfMessageId) {
      // ── EDIT FLOW ────────────────────────────────────────────────
      if (!Types.ObjectId.isValid(body.editOfMessageId)) {
        throw AppError.badRequest("editOfMessageId invalid");
      }
      const edited = await MessageModel.findOne({
        _id: body.editOfMessageId,
        sessionId: session._id,
        userId,
        role: "user",
      });
      if (!edited) {
        throw AppError.notFound("User message not found");
      }

      edited.blocks = [{ type: "text", markdown: body.text }] as Block[];
      edited.attachmentIds = attachmentIds.map((id) => new Types.ObjectId(id));
      edited.tokenEstimate = estimateTokens(body.text);
      await edited.save();

      await MessageModel.deleteMany({
        sessionId: session._id,
        _id: { $ne: edited._id },
        createdAt: { $gt: edited.createdAt },
      });

      await maybeResetSummaryIfTruncated(
        session._id,
        session.summaryUpToMessageId,
      );

      userMsgId = edited._id;
    } else {
      // ── NEW MESSAGE FLOW ─────────────────────────────────────────
      const userMsg = await MessageModel.create({
        ...(admission ? { _id: admission.userMessageId } : {}),
        sessionId: session._id,
        userId,
        role: "user",
        blocks: [{ type: "text", markdown: body.text }],
        attachmentIds: attachmentIds.map((id) => new Types.ObjectId(id)),
        status: "done",
        tokenEstimate: estimateTokens(body.text),
      });
      userMsgId = userMsg._id;
    }

    await SessionModel.updateOne(
      { _id: session._id },
      {
        $set: {
          lastMessageAt: new Date(),
          ...(session.firstRequestId && !session.publishedAt
            ? { publishedAt: new Date() }
            : {}),
        },
      },
    );

    // Phase 3 — workspace dibuat lazily oleh tool workspace saat dispatch
    // (setelah Send, dengan ownership + TTL tervalidasi), bukan di sini.

    await streamTurn({
      res,
      userId,
      sessionId: session._id,
      userMessageId: userMsgId,
      ...(admission ? { assistantId: admission.assistantId } : {}),
      ...(body.detachable && body.requestId
        ? { runKey: runKey(userId, session._id, body.requestId) }
        : {}),
      text: body.text,
      attachmentIds,
      ...(body.generation !== undefined ? { generation: body.generation } : {}),
      ...(body.deepThink ? { deepThink: true } : {}),
      ...(body.deepResearch !== undefined
        ? { deepResearch: body.deepResearch }
        : {}),
      ...(body.deepDive !== undefined ? { deepDive: body.deepDive } : {}),
    });
  };

  if (admission?.slot) {
    await withReservedSlot(admission.slot, processMessage);
  } else {
    await processMessage();
  }
}

function ownedRunKey(req: Request, res: Response) {
  const sessionId = parseSessionId(req.params.id);
  const requestId = z.uuid().parse(req.params.requestId);
  return runKey(getUserId(res), sessionId, requestId);
}

export async function stopTurn(req: Request, res: Response) {
  const sessionId = parseSessionId(req.params.id);
  const requestId = z.uuid().parse(req.params.requestId);
  const userId = getUserId(res);
  const key = runKey(userId, sessionId, requestId);
  await requestStop(key);
  // Phase 2 — cancel workspace_check job milik turn ini. Mapping lewat
  // receipt (assistantId == workspace_check.turnId), bukan semua job
  // sesi. Best-effort: kegagalan tidak menggagalkan 204.
  try {
    const { cancelWorkspaceJobsForReceipt } = await import(
      "../services/workspace/jobs.js"
    );
    // `parseSessionId` mengembalikan string; helper lifecycle mengharapkan
    // Types.ObjectId. Konversi eksplisit — jangan cast `as any` — agar
    // tipe kontrak (`userId: ObjectId`, `sessionId: ObjectId`,
    // `requestId: string`) tetap terjaga.
    await cancelWorkspaceJobsForReceipt({
      userId,
      sessionId: new Types.ObjectId(sessionId),
      requestId: key,
    });
  } catch (err) {
    logger.warn(
      { err, sessionId: String(sessionId) },
      "cancelWorkspaceJobsForReceipt failed",
    );
  }
  res.status(204).end();
}
export async function replayTurn(req: Request, res: Response) {
  const after = z.coerce
    .number()
    .int()
    .nonnegative()
    .safe()
    .parse(req.get("Last-Event-ID") ?? req.query.after ?? 0);
  const run = await readRun(ownedRunKey(req, res));
  const events = run.events
    .filter((event) => event.seq > after)
    .map((event) => {
      const raw = event as unknown as {
        seq: number;
        at: string;
        state?: string;
        type?: string;
        payload?: unknown;
      };

      // Fase 2 — replay mempertahankan tipe asli (block.delta, block.start,
      // block.end, tool.start, tool.end, status, clarification.needed,
      // clarification.resolved, webSources, sources, thinking.delta,
      // thinking.end, activity.upsert, media.progress, title, error,
      // message.end). Hanya transisi state internal (tanpa `type`) yang
      // dipetakan ke `run.status`.
      const type = raw.type ?? "run.status";
      const payload = raw.type ? raw.payload : { state: raw.state };

      const envelope = {
        runId: run.messageId,
        sessionId: String(req.params.id),
        sequence: raw.seq,
        timestamp: raw.at,
        type,
        payload,
      };

      return `id: ${raw.seq}\nevent: ${type}\ndata: ${JSON.stringify(envelope)}\n\n`;
    });
  // Bounded snapshot. The next request supplies Last-Event-ID or ?after=.
  res.setHeader("Cache-Control", "no-store");
  res.type("text/event-stream").end(events.join(""));
}

export async function getTurn(req: Request, res: Response) {
  res.setHeader("Cache-Control", "no-store");
  res.json(await readRun(ownedRunKey(req, res)));
}

export async function regenerateMessage(
  req: Request,
  res: Response,
): Promise<void> {
  // Phase 6 — regenerate belum memakai requestId/admission ticket:
  // pesan assistant target dihapus sebelum run baru dimulai dan tidak ada
  // TurnReceipt yang dapat di-replay. Bila koneksi putus di tengah
  // regenerate, klien harus menekan Regenerate lagi; backend tidak dapat
  // melanjutkan run tanpa receipt. Jalur postMessage tetap memakai
  // requestId + executeOwned untuk recovery.
  const sessionId = parseSessionId(req.params.id);
  const messageIdRaw = String(req.params.msgId ?? "");
  if (!Types.ObjectId.isValid(messageIdRaw)) {
    throw AppError.badRequest("messageId invalid");
  }

  const parsedBody = RegenerateBody.safeParse(req.body ?? {});
  if (!parsedBody.success) {
    throw AppError.invalidParams("Body tidak valid", {
      issues: z.treeifyError(parsedBody.error),
    });
  }
  const body = parsedBody.data;
  const userId = getUserId(res);

  const session = await SessionModel.findOne({ _id: sessionId, userId }).lean();
  if (!session) throw AppError.notFound();

  const target = await MessageModel.findOne({
    _id: messageIdRaw,
    sessionId: session._id,
    userId,
    role: "assistant",
  });
  if (!target) {
    throw AppError.notFound("Assistant message not found");
  }

  // Cari user message yang memicu pesan assistant ini.
  const userMsg = await MessageModel.findOne({
    sessionId: session._id,
    role: "user",
    createdAt: { $lt: target.createdAt },
  })
    .sort({ createdAt: -1 })
    .lean();
  if (!userMsg) {
    throw AppError.badRequest("No preceding user message to regenerate from");
  }

  // Phase 4 — regenerate adalah event terpisah. Catat relasi original →
  // pengganti sebelum pesan dihapus agar feedback yang sudah ada pada
  // pesan asli tetap tertaut dan dapat diaudit.
  const newAssistantId = new Types.ObjectId();
  const now = new Date();

  // Snapshot feedback sebelum delete; kalau ada, tandai sebagai
  // regeneratedOriginal + supersededBy tanpa menghapus barisnya.
  const existingFeedback = await MessageFeedbackModel.findOne({
    userId,
    messageId: target._id,
  })
    .select({ _id: 1 })
    .lean();

  try {
    await MessageRegenerateEventModel.create({
      userId,
      sessionId: session._id,
      originalMessageId: target._id,
      newMessageId: newAssistantId,
      userMessageId: userMsg._id,
      at: now,
    });
  } catch (err) {
    // Duplicate regenerate (retry) → baris sudah ada, lanjutkan.
    if ((err as { code?: number }).code !== 11000) throw err;
  }

  if (existingFeedback) {
    await MessageFeedbackModel.updateOne(
      { _id: existingFeedback._id },
      {
        $set: {
          regeneratedOriginal: true,
          supersededBy: newAssistantId,
          updatedAt: now,
        },
      },
    );
  }

  // Phase 7b — jangan hapus target assistant + tail SEBELUM turn baru
  // selesai. Bila regenerate gagal/abort, jawaban lama tetap tampil dan
  // user bisa menekan Retry dari pesan lama (setelah reload). Hapus
  // hanya ketika `streamTurn` mengembalikan status "done".
  const text = userMsg.blocks
    .map((b) => (b.type === "text" ? b.markdown : ""))
    .filter(Boolean)
    .join("\n\n");

  const attachmentIds = (userMsg.attachmentIds ?? []).map((id) =>
    id.toString(),
  );

  const wasDeepResearch =
    body.deepResearch === true ||
    target.deepResearch === true ||
    (target.webSources?.length ?? 0) > 0;
  const wasDeepDive =
    body.deepDive !== undefined ? body.deepDive : target.deepDive === true;

  const finalStatus = await streamTurn({
    res,
    userId,
    sessionId: session._id,
    assistantId: newAssistantId,
    userMessageId: userMsg._id,
    text,
    attachmentIds,
    ...(body.generation !== undefined ? { generation: body.generation } : {}),
    deepThink: body.deepThink ?? target.deepThink ?? false,
    ...(wasDeepResearch ? { deepResearch: true } : {}),
    ...(wasDeepDive ? { deepDive: true } : {}),
  });

  if (finalStatus === "done") {
    await MessageModel.deleteMany({
      sessionId: session._id,
      createdAt: { $gte: target.createdAt },
    });
    await maybeResetSummaryIfTruncated(
      session._id,
      session.summaryUpToMessageId,
    );
    await SessionModel.updateOne(
      { _id: session._id },
      { $set: { lastMessageAt: new Date() } },
    );
  }
}

export async function respondClarification(
  req: Request,
  res: Response,
): Promise<void> {
  const sessionId = parseSessionId(req.params.id);
  const body = RespondBody.parse(req.body);
  const userId = getUserId(res);

  const session = await SessionModel.findOne({ _id: sessionId, userId }).lean();
  if (!session) throw AppError.notFound();

  const result: ResolveResult = await resolvePending({
    questionId: body.questionId,
    sessionId: sessionId.toString(),
    userId: userId.toString(),
    answer: body.answer,
  });

  switch (result) {
    case "ok":
      res.json({ ok: true });
      return;
    case "not_found":
      throw AppError.notFound("Question not found or expired");
    case "forbidden":
      throw AppError.forbidden("Not your question");
    case "invalid_answer":
      throw AppError.badRequest("Jawaban tidak sesuai dengan pertanyaan.");
    case "already_answered":
      throw AppError.conflict("Question already answered");
  }
}
