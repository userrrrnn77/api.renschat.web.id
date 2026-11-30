// backend/src/controllers/feedbackController.ts
import type { Request, Response } from "express";
import { z } from "zod";
import { Types } from "mongoose";
import { SessionModel } from "../models/Session.js";
import { MessageModel } from "../models/Message.js";
import { RunVersionModel } from "../models/RunVersion.js";
import {
  FEEDBACK_REASONS,
  MessageFeedbackModel,
  type FeedbackRating,
  type IMessageFeedback,
} from "../models/MessageFeedback.js";
import { AppError } from "../middleware/error.js";
import { getUserId } from "../middleware/auth.js";
import { parseObjectIdParam as parseSessionId } from "../utils/params.js";
import {
  aggregateFeedback,
  sanitizeFeedbackForExport,
} from "../services/feedback/aggregate.js";
import {
  deriveTaskCategoryFromBlocks,
  normalizeTaskCategory,
} from "../services/feedback/taskCategory.js";

const FeedbackBody = z
  .object({
    rating: z.enum(["up", "down"]),
    reason: z.enum(FEEDBACK_REASONS).optional(),
    note: z.string().max(2000).optional(),
  })
  .refine((v) => v.rating !== "down" || v.reason !== undefined, {
    message: "reason required for downvote",
    path: ["reason"],
  });

async function loadMessageForUser(
  sessionIdRaw: string,
  messageIdRaw: string,
  userId: Types.ObjectId,
) {
  const sessionId = parseSessionId(sessionIdRaw);
  if (!Types.ObjectId.isValid(messageIdRaw)) {
    throw AppError.badRequest("messageId invalid");
  }
  const session = await SessionModel.findOne({ _id: sessionId, userId }).lean();
  if (!session) throw AppError.notFound();
  const message = await MessageModel.findOne({
    _id: messageIdRaw,
    sessionId: session._id,
    userId,
    role: "assistant",
  })
    .select({ _id: 1, blocks: 1, sessionId: 1 })
    .lean();
  if (!message) throw AppError.notFound("Assistant message not found");
  return { session, message };
}

async function lookupPromptVersion(
  messageId: string,
): Promise<string | undefined> {
  const rv = await RunVersionModel.findOne({ runId: messageId })
    .select({ promptVersion: 1 })
    .lean();
  return rv?.promptVersion ?? undefined;
}

export async function upsertMessageFeedback(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const parsed = FeedbackBody.safeParse(req.body);
  if (!parsed.success) {
    throw AppError.invalidParams("Body feedback tidak valid", {
      issues: z.treeifyError(parsed.error),
    });
  }
  const body = parsed.data;

  const { session, message } = await loadMessageForUser(
    String(req.params.id),
    String(req.params.msgId),
    userId,
  );

  const promptVersion = await lookupPromptVersion(String(message._id));
  const taskCategory = normalizeTaskCategory(
    deriveTaskCategoryFromBlocks(message.blocks),
  );

  const now = new Date();
  // Upsert idempoten: klik berulang, retry jaringan, atau ganti rating
  // semuanya menyentuh satu baris (userId, messageId).
  const result = await MessageFeedbackModel.findOneAndUpdate(
    { userId, messageId: message._id },
    {
      $set: {
        sessionId: session._id,
        runId: String(message._id),
        rating: body.rating,
        reason: body.reason ?? null,
        note: body.note ?? null,
        promptVersion: promptVersion ?? null,
        taskCategory,
        updatedAt: now,
      },
      $setOnInsert: {
        createdAt: now,
        regeneratedOriginal: false,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean();

  res.json({
    feedback: {
      messageId: String(result!.messageId),
      sessionId: String(result!.sessionId),
      rating: result!.rating,
      reason: result!.reason ?? null,
      note: result!.note ?? null,
      promptVersion: result!.promptVersion ?? null,
      taskCategory: result!.taskCategory ?? null,
      regeneratedOriginal: result!.regeneratedOriginal,
      supersededBy: result!.supersededBy ? String(result!.supersededBy) : null,
      createdAt: result!.createdAt.toISOString(),
      updatedAt: result!.updatedAt.toISOString(),
    },
  });
}

export async function withdrawMessageFeedback(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const { message } = await loadMessageForUser(
    String(req.params.id),
    String(req.params.msgId),
    userId,
  );
  // Idempoten: 204 baik ada maupun tidak ada. Tidak membocorkan
  // keberadaan feedback user lain karena query di-scope userId.
  await MessageFeedbackModel.deleteOne({
    userId,
    messageId: message._id,
  });
  res.status(204).end();
}

export async function getMessageFeedback(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const { message } = await loadMessageForUser(
    String(req.params.id),
    String(req.params.msgId),
    userId,
  );
  const row = await MessageFeedbackModel.findOne({
    userId,
    messageId: message._id,
  }).lean();
  res.setHeader("Cache-Control", "no-store");
  if (!row) {
    res.json({ feedback: null });
    return;
  }
  res.json({
    feedback: {
      messageId: String(row.messageId),
      rating: row.rating,
      reason: row.reason ?? null,
      note: row.note ?? null,
      promptVersion: row.promptVersion ?? null,
      taskCategory: row.taskCategory ?? null,
      regeneratedOriginal: row.regeneratedOriginal,
      supersededBy: row.supersededBy ? String(row.supersededBy) : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    },
  });
}

export async function aggregateFeedbackHandler(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const now = new Date();
  const fromDefault = new Date(now.getTime() - 90 * 24 * 3600 * 1000);
  const from = req.query.from ? new Date(String(req.query.from)) : fromDefault;
  const to = req.query.to ? new Date(String(req.query.to)) : now;
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw AppError.badRequest("Invalid window");
  }

  const sessions = await SessionModel.find({ userId })
    .select({ _id: 1 })
    .lean();
  const sessionIds = sessions.map((s) => s._id);
  if (sessionIds.length === 0) {
    res.json({
      buckets: [],
      totals: {
        up: 0,
        down: 0,
        totalRated: 0,
        regeneratedFromDown: 0,
        totalAssistantMessages: 0,
      },
      window: { from: from.toISOString(), to: to.toISOString() },
    });
    return;
  }

  const assistantMessages = await MessageModel.find({
    sessionId: { $in: sessionIds },
    role: "assistant",
    status: "done",
    createdAt: { $gte: from, $lte: to },
  })
    .select({ _id: 1 })
    .lean();

  const messageIds = assistantMessages.map((m) => m._id);
  const runVersions =
    messageIds.length === 0
      ? []
      : await RunVersionModel.find({
          runId: { $in: messageIds.map((id) => String(id)) },
        })
          .select({ runId: 1, promptVersion: 1 })
          .lean();
  const versionByMessage = new Map<string, string>();
  for (const rv of runVersions) {
    versionByMessage.set(rv.runId, rv.promptVersion);
  }

  const feedbacks =
    messageIds.length === 0
      ? []
      : await MessageFeedbackModel.find({
          messageId: { $in: messageIds },
          createdAt: { $gte: from, $lte: to },
        }).lean();

  const result = aggregateFeedback({
    feedback: feedbacks.map((f) => ({
      messageId: String(f.messageId),
      ...(f.promptVersion !== undefined
        ? { promptVersion: f.promptVersion }
        : {}),
      ...(f.taskCategory !== undefined ? { taskCategory: f.taskCategory } : {}),
      rating: f.rating,
      regeneratedOriginal: f.regeneratedOriginal,
    })),
    assistantMessages: assistantMessages.map((m) => ({
      messageId: String(m._id),
      ...(versionByMessage.has(String(m._id))
        ? { promptVersion: versionByMessage.get(String(m._id))! }
        : {}),
    })),
  });

  res.setHeader("Cache-Control", "no-store");
  res.json({
    ...result,
    window: { from: from.toISOString(), to: to.toISOString() },
  });
}

export async function listFeedbackCases(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  // Phase 4 — assign literal agar `rating` bertipe FeedbackRating, bukan
  // `string`. Ternary implisit sebelumnya di-widen oleh TS sehingga
  // filter tidak cocok dengan schema Mongoose yang mengunci enum.
  const ratingParam = req.query.rating;
  const ratingFilter: { rating?: FeedbackRating } = {};
  if (ratingParam === "up") {
    ratingFilter.rating = "up";
  } else if (ratingParam === "down") {
    ratingFilter.rating = "down";
  }

  // `.lean()` di Mongoose menghasilkan union yang memuat varian
  // `Pick<IMessageFeedback, never>` (= `{}`), yang membuat `.map` ke
  // `sanitizeFeedbackForExport(row: IMessageFeedback)` gagal. Cast ke
  // bentuk konkret menghapus varian kosong; runtime identik.
  const rows = (await MessageFeedbackModel.find({
    userId,
    ...ratingFilter,
  })
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean()) as Array<IMessageFeedback & { _id: Types.ObjectId }>;

  res.setHeader("Cache-Control", "no-store");
  res.json({
    cases: rows.map(sanitizeFeedbackForExport),
    sanitized: true,
    note: "Kasus diekspor tanpa blok chat; traceRef menautkan ke Phase 1 via runId.",
  });
}
