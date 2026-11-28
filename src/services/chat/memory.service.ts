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
  const legacyOnly = notes.filter((n) => (n.scope ?? "user") === "user");
  await UserModel.updateOne(
    { _id: userId },
    { $set: { savedNotes: legacyOnly.map(noteToLegacy) } },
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
  const merged = mergeByKey(existingNotes, migrated);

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

function noteKey(
  n: Pick<IUserMemoryNote, "scope" | "sessionId" | "topic">,
): string {
  const scope: MemoryScope = n.scope ?? "user";
  const sid = scope === "session" && n.sessionId ? String(n.sessionId) : "g";
  return `${scope}:${sid}:${normTopic(n.topic)}`;
}

function mergeByKey(
  a: IUserMemoryNote[],
  b: IUserMemoryNote[],
): IUserMemoryNote[] {
  const byKey = new Map<string, IUserMemoryNote>();
  for (const n of a) byKey.set(noteKey(n), n);
  for (const n of b) {
    const k = noteKey(n);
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
  const scope = input.scope ?? "user";
  const sessionId = scope === "session" ? input.sessionId ?? null : null;
  if (scope === "session" && !sessionId) {
    throw new Error("upsertNote: sessionId required for scope=session");
  }
  await migrateIfNeeded(input.userId);

  const key = noteKey({ scope, sessionId, topic: input.topic });
  const now = new Date();

  for (let attempt = 0; attempt < 3; attempt++) {
    const doc = await UserMemoryModel.findOne({
      userId: input.userId,
    }).lean();
    const notes = (doc?.notes ?? []) as IUserMemoryNote[];
    const existing = notes.find((n) => noteKey(n) === key);

    const next: IUserMemoryNote = existing
      ? {
          ...existing,
          topic: input.topic,
          text: input.text,
          scope,
          sessionId,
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
          sessionId,
          source: input.source ?? "user",
          provenance: input.provenance,
          version: 1,
          createdAt: now,
          updatedAt: now,
          expiresAt: input.expiresAt ?? null,
        };

    const after = mergeByKey(
      notes.filter((n) => noteKey(n) !== key),
      [next],
    );

    const filter = doc
      ? { userId: input.userId, updatedAt: doc.updatedAt }
      : { userId: input.userId };
    const res = await UserMemoryModel.updateOne(
      filter,
      { $set: { notes: after, migratedFromSavedNotesV1: true } },
      { upsert: !doc },
    );
    const ok = doc ? res.matchedCount === 1 : res.upsertedCount === 1;
    if (ok) {
      invalidateUser(input.userId.toString());
      await syncLegacyUserDoc(input.userId, after);
      return next;
    }
  }
  throw new Error("upsertNote: concurrent update conflict");
}

export async function deleteNote(
  userId: Types.ObjectId,
  noteId: string,
): Promise<boolean> {
  await migrateIfNeeded(userId);
  for (let attempt = 0; attempt < 3; attempt++) {
    const doc = await UserMemoryModel.findOne({ userId }).lean();
    if (!doc) return false;
    const before = (doc.notes ?? []) as IUserMemoryNote[];
    const after = before.filter((n) => n.id !== noteId);
    if (after.length === before.length) return false;

    const res = await UserMemoryModel.updateOne(
      { userId, updatedAt: doc.updatedAt },
      { $set: { notes: after } },
    );
    if (res.matchedCount === 1) {
      invalidateUser(userId.toString());
      await syncLegacyUserDoc(userId, after);
      return true;
    }
  }
  return false;
}

export async function deleteAllNotes(userId: Types.ObjectId): Promise<boolean> {
  await migrateIfNeeded(userId);
  for (let attempt = 0; attempt < 3; attempt++) {
    const doc = await UserMemoryModel.findOne({ userId }).lean();
    const before = (doc?.notes ?? []) as IUserMemoryNote[];
    if (before.length === 0) return false;

    const filter = doc
      ? { userId, updatedAt: doc.updatedAt }
      : { userId };
    const res = await UserMemoryModel.updateOne(filter, {
      $set: { notes: [] },
    });
    if (doc && res.matchedCount === 1) {
      invalidateUser(userId.toString());
      await syncLegacyUserDoc(userId, []);
      return true;
    }
  }
  return false;
}
