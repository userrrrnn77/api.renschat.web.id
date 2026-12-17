// src/controllers/sessionsController.ts

import type { Request, Response } from "express";
import { z } from "zod";
import { Types } from "mongoose";
import { SessionModel } from "../models/Session.js";
import { MessageModel } from "../models/Message.js";
import { FileDocModel } from "../models/FileDoc.js";
import { ProjectModel } from "../models/Project.js";
import { ChunkModel } from "../models/Chunk.js";
import { ToolRunModel } from "../models/ToolRun.js";
import { TurnQuestionModel } from "../models/TurnQuestion.js";
import { TurnReceiptModel } from "../models/TurnReceipt.js";
import { AppError } from "../middleware/error.js";
import { getUserId } from "../middleware/auth.js";
import { parseObjectIdParam as parseSessionId } from "../utils/params.js";
import { deleteFileDoc } from "../services/uploads/delete.js";
import { makePublicLineFilter } from "../services/chat/publicProse.js";
import { listToolNames } from "../services/tools/registry.js";
import { closeWorkspace } from "../services/workspace/lifecycle.js";
import { logger } from "../config/logger.js";

// ─── Schemas ───────────────────────────────────────────────────────────────

const CreateBody = z.object({
  title: z.string().min(1).max(200).trim().optional(),
  projectId: z.string().regex(/^[a-f0-9]{24}$/i).optional(),
  firstRequestId: z.string().min(1).max(128).optional(),
});

const PatchBody = z.object({
  title: z.string().min(1).max(200).trim().optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
  // Phase 8A — tautkan sesi ke project. `null` = lepas tautan.
  projectId: z
    .union([z.string().regex(/^[a-f0-9]{24}$/i), z.null()])
    .optional(),
});

const ListQuery = z.object({
  cursor: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  projectId: z.string().regex(/^[a-f0-9]{24}$/i).optional(),
});

const GetQuery = z.object({
  pair: z
    .string()
    .regex(/^[a-f0-9]{24},[a-f0-9]{24}$/i)
    .optional(),
  cursor: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

// ─── Helpers ───────────────────────────────────────────────────────────────

interface SessionLike {
  _id: unknown;
  title: string;
  titleAuto?: boolean;
  pinned: boolean;
  archived: boolean;
  projectId?: unknown;
  lastMessageAt?: Date | null;
  createdAt: Date;
}

function serializeSession(s: SessionLike): {
  id: string;
  title: string;
  titleAuto: boolean;
  pinned: boolean;
  archived: boolean;
  projectId: string | null;
  lastMessageAt: string | null;
  createdAt: string;
} {
  return {
    id: String(s._id),
    title: s.title,
    titleAuto: s.titleAuto ?? true,
    pinned: s.pinned,
    archived: s.archived,
    projectId:
      s.projectId !== undefined && s.projectId !== null
        ? String(s.projectId)
        : null,
    lastMessageAt: s.lastMessageAt?.toISOString() ?? null,
    createdAt: s.createdAt.toISOString(),
  };
}

// ─── Handlers ──────────────────────────────────────────────────────────────

export async function listSessions(req: Request, res: Response): Promise<void> {
  const q = ListQuery.parse(req.query);
  const userId = getUserId(res);

  const filter: Record<string, unknown> = { userId, archived: false };
  // Sesi prep (firstRequestId) tersembunyi sampai user message persisten.
  // Sesi lama tanpa firstRequestId tetap terlihat, termasuk saat filter
  // projectId dan pagination cursor aktif.
  filter.$nor = [{ firstRequestId: { $ne: null }, publishedAt: null }];
  if (q.projectId) {
    // Filter di DB sebelum pagination; cursor tetap konsisten dan sesi lama
    // tanpa projectId tetap terjangkau lewat GET /api/sessions tanpa filter.
    filter.projectId = new Types.ObjectId(q.projectId);
  }
  if (q.cursor) filter.lastMessageAt = { $lt: new Date(q.cursor) };

  const items = await SessionModel.find(filter)
    .sort({ lastMessageAt: -1, _id: -1 })
    .limit(q.limit + 1)
    .lean();

  const hasMore = items.length > q.limit;
  const page = hasMore ? items.slice(0, q.limit) : items;
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last?.lastMessageAt ? last.lastMessageAt.toISOString() : null;

  res.json({ items: page.map(serializeSession), nextCursor });
}

export async function createSession(
  req: Request,
  res: Response,
): Promise<void> {
  const body = CreateBody.parse(req.body);
  const userId = getUserId(res);

  // Idempoten per (userId, firstRequestId): dua request bersamaan atau
  // retry setelah response create hilang memakai sesi yang sama.
  if (body.firstRequestId) {
    const existing = await SessionModel.findOne({
      userId,
      firstRequestId: body.firstRequestId,
    }).lean();
    if (existing) {
      res.status(200).json(serializeSession(existing));
      return;
    }
  }

  let projectId: Types.ObjectId | undefined;
  if (body.projectId) {
    const project = await ProjectModel.findOne({
      _id: body.projectId,
      userId,
      archived: false,
    })
      .select({ _id: 1 })
      .lean();
    if (!project) throw AppError.badRequest("Project not found or archived");
    projectId = project._id as Types.ObjectId;
  }

  try {
    const s = await SessionModel.create({
      userId,
      title: body.title ?? "New Chat",
      titleAuto: body.title === undefined,
      ...(projectId ? { projectId } : {}),
      ...(body.firstRequestId ? { firstRequestId: body.firstRequestId } : {}),
    });
    res.status(201).json(serializeSession(s));
  } catch (err) {
    if (
      body.firstRequestId &&
      err &&
      typeof err === "object" &&
      "code" in err &&
      err.code === 11000
    ) {
      const winner = await SessionModel.findOne({
        userId,
        firstRequestId: body.firstRequestId,
      }).lean();
      if (winner) {
        res.status(200).json(serializeSession(winner));
        return;
      }
    }
    throw err;
  }
}

export async function getSession(req: Request, res: Response): Promise<void> {
  const id = parseSessionId(req.params.id);
  const q = GetQuery.parse(req.query);
  const userId = getUserId(res);

  const session = await SessionModel.findOne({ _id: id, userId }).lean();
  if (!session) throw AppError.notFound();

  const msgFilter: Record<string, unknown> = { sessionId: session._id };
  if (q.pair) msgFilter._id = { $in: q.pair.split(",") };
  if (q.cursor) msgFilter.createdAt = { $lt: new Date(q.cursor) };

  const msgs = await MessageModel.find(msgFilter)
    .sort({ createdAt: -1 })
    .limit(q.limit + 1)
    .lean();

  const hasMore = msgs.length > q.limit;
  const page = hasMore ? msgs.slice(0, q.limit) : msgs;
  page.reverse();

  const attachmentIds = [
    ...new Set(
      page.flatMap((message) => (message.attachmentIds ?? []).map(String)),
    ),
  ];

  const attachmentDocs = attachmentIds.length
    ? await FileDocModel.find({
        _id: { $in: attachmentIds },
        sessionId: session._id,
        userId,
      })
        .select({ _id: 1, name: 1, mime: 1, size: 1 })
        .lean()
    : [];

  const attachmentById = new Map(
    attachmentDocs.map(
      (file) =>
        [
          String(file._id),
          {
            id: String(file._id),
            name: file.name,
            mime: file.mime,
            size: file.size,
          },
        ] as const,
    ),
  );

  const nextCursor =
    hasMore && page[0]?.createdAt ? page[0].createdAt.toISOString() : null;

  const publicLine = makePublicLineFilter(listToolNames());

  res.json({
    session: {
      ...serializeSession(session),
      summary: session.summary,
    },
    messages: page.map((m) => {
      // Phase 1 — filter text kosong lewat flatMap dan kumpulkan index
      // original yang dibuang agar `beforeIndex` activity bisa dipetakan
      // ulang. Blok non-text selalu lolos.
      const removedIndices: number[] = [];
      const filteredBlocks =
        m.role === "assistant"
          ? m.blocks.flatMap((block, originalIndex): typeof m.blocks => {
              if (block.type !== "text") return [block];

              const markdown = block.markdown
                .split("\n")
                .map(publicLine)
                .join("\n")
                .trim();

              if (markdown) return [{ ...block, markdown }];
              removedIndices.push(originalIndex);
              return [];
            })
          : m.blocks;

      // Remap `beforeIndex` bila ada blok yang dibuang. Pesan lama tanpa
      // field `activity` tetap `undefined` (hindari backfill).
      const activity =
        m.role === "assistant" && m.activity
          ? m.activity.map((a) => ({
              ...a,
              beforeIndex:
                removedIndices.length === 0
                  ? a.beforeIndex
                  : Math.max(
                      0,
                      a.beforeIndex -
                        removedIndices.filter((r) => r < a.beforeIndex).length,
                    ),
            }))
          : m.activity;

      return {
        id: String(m._id),
        role: m.role,
        ...(m.role === "user" && {
          attachments: (m.attachmentIds ?? []).flatMap((id) => {
            const file = attachmentById.get(String(id));
            return file ? [file] : [];
          }),
        }),
        blocks: filteredBlocks,
        ...(activity !== undefined && activity.length > 0 ? { activity } : {}),
        status: m.status,
        ...(m.errorCode ? { errorCode: m.errorCode } : {}),
        ...(m.webSources?.length ? { webSources: m.webSources } : {}),
        ...(m.sources !== undefined ? { sources: m.sources } : {}),
        ...(m.truncated ? { truncated: true } : {}),
        ...(m.limitReason ? { limitReason: m.limitReason } : {}),
        createdAt: m.createdAt.toISOString(),
      };
    }),
    nextCursor,
  });
}

export async function patchSession(req: Request, res: Response): Promise<void> {
  const id = parseSessionId(req.params.id);
  const body = PatchBody.parse(req.body);

  const update: Record<string, unknown> = {};
  if (body.title !== undefined) {
    update.title = body.title;
    update.titleAuto = false;
  }
  if (body.pinned !== undefined) update.pinned = body.pinned;
  if (body.archived !== undefined) update.archived = body.archived;
  if (body.projectId !== undefined) {
    // Validasi project milik user & tidak arsip sebelum di-set.
    if (body.projectId !== null) {
      const owns = await ProjectModel.findOne({
        _id: body.projectId,
        userId: getUserId(res),
        archived: false,
      })
        .select({ _id: 1 })
        .lean();
      if (!owns) {
        throw AppError.badRequest("Project not found or archived");
      }
      update.projectId = owns._id;
    } else {
      update.projectId = null;
    }
  }

  if (Object.keys(update).length === 0) {
    throw AppError.badRequest("No fields to update");
  }

  const s = await SessionModel.findOneAndUpdate(
    { _id: id, userId: getUserId(res) },
    update,
    { returnDocument: "after" },
  ).lean();
  if (!s) throw AppError.notFound();

  res.json(serializeSession(s));
}

export async function deleteSession(
  req: Request,
  res: Response,
): Promise<void> {
  const id = parseSessionId(req.params.id);

  const session = await SessionModel.findOne({
    _id: id,
    userId: getUserId(res),
  }).lean();
  if (!session) throw AppError.notFound();

  // Phase 1 — tandai closing, hentikan pekerjaan terkait, dan cleanup
  // workspace SEBELUM menghapus sesi. closeWorkspace idempoten; aman
  // bila flag off atau workspace belum pernah dibuat (lazy create).
  try {
    await closeWorkspace({
      sessionId: session._id,
      reason: "session_deleted",
      expectedUserId: session.userId,
    });
  } catch (err) {
    logger.warn(
      { err, sessionId: String(session._id) },
      "workspace close on session delete failed",
    );
  }

  const files = await FileDocModel.find({ sessionId: session._id })
    .select({ _id: 1 })
    .lean();

  for (const file of files) {
    await deleteFileDoc({ _id: file._id, userId: session.userId });
  }

  await Promise.all([
    MessageModel.deleteMany({ sessionId: session._id }),
    ChunkModel.deleteMany({ sessionId: session._id }),
    ToolRunModel.deleteMany({ sessionId: session._id }),
    TurnQuestionModel.deleteMany({ sessionId: session._id.toString() }),
    TurnReceiptModel.deleteMany({ sessionId: session._id }),
    SessionModel.deleteOne({ _id: session._id }),
  ]);

  res.status(204).end();
}
