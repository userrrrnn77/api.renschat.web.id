// src/controllers/memoryController.ts
import type { Request, Response } from "express";
import { z } from "zod";
import { Types } from "mongoose";
import { getUserId } from "../middleware/auth.js";
import { AppError } from "../middleware/error.js";
import {
  deleteAllNotes,
  deleteNote,
  listNotes,
  upsertNote,
} from "../services/chat/memory.service.js";

const UpsertBody = z
  .object({
    topic: z.string().min(1).max(200).trim(),
    text: z.string().min(1).max(4000).trim(),
    scope: z.enum(["user", "session"]).default("user"),
    sessionId: z
      .string()
      .refine((v) => /^[a-f0-9]{24}$/i.test(v), {
        message: "Invalid sessionId",
      })
      .optional(),
    expiresAt: z.string().datetime().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.scope === "session" && !v.sessionId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sessionId"],
        message: "sessionId required when scope=session",
      });
    }
    if (v.scope === "user" && v.sessionId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sessionId"],
        message: "sessionId not allowed when scope=user",
      });
    }
  });

function shapeNote(n: Awaited<ReturnType<typeof listNotes>>[number]) {
  return {
    id: n.id,
    topic: n.topic,
    text: n.text,
    scope: n.scope,
    sessionId: n.sessionId ? String(n.sessionId) : null,
    source: n.source,
    version: n.version,
    createdAt: n.createdAt.toISOString(),
    updatedAt: n.updatedAt.toISOString(),
    expiresAt: n.expiresAt ? n.expiresAt.toISOString() : null,
  };
}

export async function listMemory(req: Request, res: Response): Promise<void> {
  const notes = await listNotes(getUserId(res));
  res.json({ notes: notes.map(shapeNote) });
}

export async function upsertMemory(req: Request, res: Response): Promise<void> {
  const body = UpsertBody.parse(req.body);
  const note = await upsertNote({
    userId: getUserId(res),
    topic: body.topic,
    text: body.text,
    scope: body.scope,
    sessionId: body.sessionId ? new Types.ObjectId(body.sessionId) : null,
    source: "user",
    expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
  });
  res.status(201).json(shapeNote(note));
}

export async function deleteMemory(req: Request, res: Response): Promise<void> {
  const raw = req.params.noteId;
  if (typeof raw !== "string" || raw.length === 0) {
    throw AppError.badRequest("Missing noteId");
  }
  const ok = await deleteNote(getUserId(res), raw);
  if (!ok) throw AppError.notFound();
  res.status(204).end();
}

export async function deleteAllMemory(
  req: Request,
  res: Response,
): Promise<void> {
  const ok = await deleteAllNotes(getUserId(res));
  if (!ok) {
    res.status(204).end();
    return;
  }
  res.status(204).end();
}
