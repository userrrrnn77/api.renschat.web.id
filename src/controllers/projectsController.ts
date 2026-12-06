// backend/src/controllers/projectsController.ts
import type { Request, Response } from "express";
import { z } from "zod";
import { ProjectModel } from "../models/Project.js";
import { SessionModel } from "../models/Session.js";
import { FileDocModel } from "../models/FileDoc.js";
import { ChunkModel } from "../models/Chunk.js";
import { deleteFileDoc } from "../services/uploads/delete.js";
import { AppError } from "../middleware/error.js";
import { getUserId } from "../middleware/auth.js";
import { parseObjectIdParam as parseProjectId } from "../utils/params.js";

const CreateBody = z.object({
  name: z.string().min(1).max(200).trim(),
  description: z.string().max(2000).optional(),
  stack: z.array(z.string().min(1).max(64)).max(64).optional(),
  runtime: z.string().max(200).optional(),
  instructions: z.array(z.string().min(1).max(2000)).max(64).optional(),
  knownScope: z.array(z.string().min(1).max(200)).max(64).optional(),
});

const PatchBody = z.object({
  name: z.string().min(1).max(200).trim().optional(),
  description: z.string().max(2000).optional(),
  stack: z.array(z.string().min(1).max(64)).max(64).optional(),
  runtime: z.string().max(200).optional(),
  instructions: z.array(z.string().min(1).max(2000)).max(64).optional(),
  knownScope: z.array(z.string().min(1).max(200)).max(64).optional(),
  archived: z.boolean().optional(),
});

const ListQuery = z.object({
  archived: z.enum(["true", "false"]).optional(),
});

const ListFilesQuery = z.object({
  cursor: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

function serializeProject(p: {
  _id: unknown;
  name: string;
  description?: string;
  stack?: string[] | null;
  runtime?: string;
  instructions?: string[] | null;
  knownScope?: string[] | null;
  archived?: boolean;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: String(p._id),
    name: p.name,
    description: p.description ?? "",
    stack: p.stack ?? [],
    runtime: p.runtime ?? "",
    instructions: p.instructions ?? [],
    knownScope: p.knownScope ?? [],
    archived: p.archived === true,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

export async function listProjects(req: Request, res: Response): Promise<void> {
  const q = ListQuery.parse(req.query);
  const userId = getUserId(res);
  const filter: Record<string, unknown> = { userId };
  if (q.archived === "true") filter.archived = true;
  else if (q.archived === "false") filter.archived = false;

  const items = await ProjectModel.find(filter)
    .sort({ updatedAt: -1, _id: -1 })
    .limit(200)
    .lean();

  res.setHeader("Cache-Control", "no-store");
  res.json({ items: items.map(serializeProject) });
}

export async function listProjectFiles(
  req: Request,
  res: Response,
): Promise<void> {
  const id = parseProjectId(req.params.id);
  const userId = getUserId(res);
  const q = ListFilesQuery.parse(req.query);

  const project = await ProjectModel.findOne({ _id: id, userId })
    .select({ _id: 1 })
    .lean();
  if (!project) throw AppError.notFound();

  const filter: Record<string, unknown> = { projectId: id, userId };
  if (q.cursor) filter.createdAt = { $lt: new Date(q.cursor) };

  const items = await FileDocModel.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(q.limit + 1)
    .select({
      _id: 1,
      name: 1,
      mime: 1,
      size: 1,
      status: 1,
      extract: 1,
      error: 1,
      createdAt: 1,
    })
    .lean();

  const hasMore = items.length > q.limit;
  const page = hasMore ? items.slice(0, q.limit) : items;
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last?.createdAt ? last.createdAt.toISOString() : null;

  res.setHeader("Cache-Control", "no-store");
  res.json({
    items: page.map((f) => ({
      id: String(f._id),
      name: f.name,
      mime: f.mime,
      size: f.size,
      status: f.status,
      contextReadable:
        f.status === "ready" && !!f.extract && (f.extract.chars ?? 0) > 0,
      ...(f.error ? { error: f.error } : {}),
    })),
    nextCursor,
  });
}

export async function createProject(
  req: Request,
  res: Response,
): Promise<void> {
  const body = CreateBody.parse(req.body);
  const doc = await ProjectModel.create({
    userId: getUserId(res),
    name: body.name,
    description: body.description ?? "",
    stack: body.stack ?? [],
    runtime: body.runtime ?? "",
    instructions: body.instructions ?? [],
    knownScope: body.knownScope ?? [],
    archived: false,
  });
  res.status(201).json(serializeProject(doc));
}

export async function getProject(req: Request, res: Response): Promise<void> {
  const id = parseProjectId(req.params.id);
  const doc = await ProjectModel.findOne({
    _id: id,
    userId: getUserId(res),
  }).lean();
  if (!doc) throw AppError.notFound();
  res.setHeader("Cache-Control", "no-store");
  res.json(serializeProject(doc));
}

export async function patchProject(req: Request, res: Response): Promise<void> {
  const id = parseProjectId(req.params.id);
  const body = PatchBody.parse(req.body);

  const update: Record<string, unknown> = {};
  if (body.name !== undefined) update.name = body.name;
  if (body.description !== undefined) update.description = body.description;
  if (body.stack !== undefined) update.stack = body.stack;
  if (body.runtime !== undefined) update.runtime = body.runtime;
  if (body.instructions !== undefined) update.instructions = body.instructions;
  if (body.knownScope !== undefined) update.knownScope = body.knownScope;
  if (body.archived !== undefined) update.archived = body.archived;

  if (Object.keys(update).length === 0) {
    throw AppError.badRequest("No fields to update");
  }

  // `updatedAt` di-set otomatis oleh mongoose timestamps. Nilai baru
  // dipakai sebagai bagian cache fingerprint di coordinator.
  const doc = await ProjectModel.findOneAndUpdate(
    { _id: id, userId: getUserId(res) },
    update,
    { returnDocument: "after" },
  ).lean();
  if (!doc) throw AppError.notFound();

  res.json(serializeProject(doc));
}

export async function deleteProject(
  req: Request,
  res: Response,
): Promise<void> {
  const id = parseProjectId(req.params.id);
  const userId = getUserId(res);

  const doc = await ProjectModel.findOne({ _id: id, userId })
    .select({ _id: 1 })
    .lean();
  if (!doc) throw AppError.notFound();

  // Unlink sesi dulu agar sesi lama tetap terbuka tanpa project.
  await SessionModel.updateMany(
    { userId, projectId: doc._id },
    { $set: { projectId: null } },
  );

  const files = await FileDocModel.find({ userId, projectId: doc._id })
    .select({ _id: 1 })
    .lean();
  for (const file of files) {
    await deleteFileDoc({ _id: file._id, userId });
  }
  await ChunkModel.deleteMany({ projectId: doc._id });

  await ProjectModel.deleteOne({ _id: doc._id, userId });
  res.status(204).end();
}
