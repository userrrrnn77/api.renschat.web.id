// src/services/chat/memory.service.ts
import { randomUUID } from "node:crypto";
import { Types } from "mongoose";
import { UserModel } from "../../models/User.js";
import {
  UserMemoryModel,
  type IUserMemoryNote,
  type MemoryScope,
} from "../../models/UserMemory.js";
import { logger } from "../../config/logger.js";
import {
  getCachedNotes,
  invalidateUser,
  setCachedNotes,
} from "./memoryCache.js";

function normTopic(s: string): string {
  return s.normalize("NFKC").trim().toLowerCase();
}

function noteToLegacy(n: IUserMemoryNote) {
  return {
    topic: n.topic,
    text: n.text,
    source: "user" as const,
    expiresAt: n.expiresAt ?? undefined,
  };
}

async function syncLegacyUserDoc(
  userId: Types.ObjectId,
  notes: IUserMemoryNote[],
): Promise<void> {
  await UserModel.updateOne(
    { _id: userId },
    { $set: { savedNotes: notes.map(noteToLegacy) } },
  ).catch((err: unknown) => {
    logger.warn({ err, userId: userId.toString() }, "syncLegacyUserDoc failed");
  });
}

async function migrateIfNeeded(
  userId: Types.ObjectId,
): Promise<IUserMemoryNote[]> {
  const cached = getCachedNotes(userId.toString());
  if (cached) return cached;

  const doc = await UserMemoryModel.findOne({ userId }).lean();
  if (doc && doc.migratedFromSavedNotesV1) {
    const notes = doc.notes as IUserMemoryNote[];
    setCachedNotes(userId.toString(), notes);
    return notes;
  }

  const legacy = await UserModel.findById(userId).select("savedNotes").lean();
  const savedNotes = (legacy?.savedNotes ?? []) as Array<{
    topic: string;
    text: string;
    expiresAt?: Date;
  }>;

  const now = new Date();
  const migrated: IUserMemoryNote[] = savedNotes.map((n) => ({
    id: randomUUID(),
    topic: n.topic,
    text: n.text,
    scope: "user",
    sessionId: null,
    source: "user",
    version: 1,
    createdAt: now,
    updatedAt: now,
    expiresAt: n.expiresAt ?? null,
  }));

  const existingNotes = (doc?.notes ?? []) as IUserMemoryNote[];
  const merged = mergeByTopic(existingNotes, migrated);

  await UserMemoryModel.updateOne(
    { userId },
    { $set: { notes: merged, migratedFromSavedNotesV1: true } },
    { upsert: true },
  );
  setCachedNotes(userId.toString(), merged);
  logger.info(
    { userId: userId.toString(), count: merged.length },
    "memory: migrated savedNotes",
  );
  return merged;
}

function mergeByTopic(
  a: IUserMemoryNote[],
  b: IUserMemoryNote[],
): IUserMemoryNote[] {
  const byKey = new Map<string, IUserMemoryNote>();
  for (const n of a) byKey.set(normTopic(n.topic), n);
  for (const n of b) {
    const k = normTopic(n.topic);
    const cur = byKey.get(k);
    if (!cur || n.updatedAt.getTime() >= cur.updatedAt.getTime()) {
      byKey.set(k, n);
    }
  }
  return [...byKey.values()];
}

export interface UpsertNoteInput {
  userId: Types.ObjectId;
  topic: string;
  text: string;
  scope?: MemoryScope;
  sessionId?: Types.ObjectId | null;
  source?: "user" | "system";
  provenance?: {
    turnId?: Types.ObjectId;
    messageId?: Types.ObjectId;
    note?: string;
  };
  expiresAt?: Date | null;
}

export async function listNotes(
  userId: Types.ObjectId,
): Promise<IUserMemoryNote[]> {
  return migrateIfNeeded(userId);
}

export async function upsertNote(
  input: UpsertNoteInput,
): Promise<IUserMemoryNote> {
  const notes = await migrateIfNeeded(input.userId);
  const now = new Date();
  const scope = input.scope ?? "user";
  const key = normTopic(input.topic);
  const existing = notes.find(
    (n) => normTopic(n.topic) === key && (n.scope ?? "user") === scope,
  );

  const next: IUserMemoryNote = existing
    ? {
        ...existing,
        topic: input.topic,
        text: input.text,
        source: input.source ?? existing.source,
        provenance: input.provenance ?? existing.provenance,
        version: (existing.version ?? 1) + 1,
        updatedAt: now,
        expiresAt: input.expiresAt ?? existing.expiresAt ?? null,
      }
    : {
        id: randomUUID(),
        topic: input.topic,
        text: input.text,
        scope,
        sessionId: input.sessionId ?? null,
        source: input.source ?? "user",
        provenance: input.provenance,
        version: 1,
        createdAt: now,
        updatedAt: now,
        expiresAt: input.expiresAt ?? null,
      };

  const after = mergeByTopic(
    notes.filter((n) => !(normTopic(n.topic) === key && n.scope === scope)),
    [next],
  );

  await UserMemoryModel.updateOne(
    { userId: input.userId },
    { $set: { notes: after, migratedFromSavedNotesV1: true } },
    { upsert: true },
  );
  invalidateUser(input.userId.toString());
  await syncLegacyUserDoc(input.userId, after);
  return next;
}

export async function deleteNote(
  userId: Types.ObjectId,
  noteId: string,
): Promise<boolean> {
  const before = await migrateIfNeeded(userId);
  const after = before.filter((n) => n.id !== noteId);
  if (after.length === before.length) return false;

  await UserMemoryModel.updateOne({ userId }, { $set: { notes: after } });
  invalidateUser(userId.toString());
  await syncLegacyUserDoc(userId, after);
  return true;
}

export async function deleteAllNotes(userId: Types.ObjectId): Promise<boolean> {
  const before = await migrateIfNeeded(userId);
  if (before.length === 0) return false;
  await UserMemoryModel.updateOne({ userId }, { $set: { notes: [] } });
  invalidateUser(userId.toString());
  await syncLegacyUserDoc(userId, []);
  return true;
}
