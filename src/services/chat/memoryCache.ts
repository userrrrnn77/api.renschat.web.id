// src/services/chat/memoryCache.ts
import { logger } from "../../config/logger.js";
import type { IUserMemoryNote } from "../../models/UserMemory.js";

const TTL_MS = 60_000;
const MAX_ENTRIES = 500;

interface Entry {
  notes: IUserMemoryNote[];
  expiresAt: number;
}

const store = new Map<string, Entry>();

function evict(): void {
  if (store.size <= MAX_ENTRIES) return;
  const now = Date.now();
  for (const [k, v] of store) {
    if (v.expiresAt <= now) store.delete(k);
  }
  if (store.size <= MAX_ENTRIES) return;
  const excess = store.size - MAX_ENTRIES;
  let i = 0;
  for (const k of store.keys()) {
    if (i++ >= excess) break;
    store.delete(k);
  }
}

export function getCachedNotes(userId: string): IUserMemoryNote[] | null {
  const e = store.get(userId);
  if (!e) return null;
  if (e.expiresAt <= Date.now()) {
    store.delete(userId);
    return null;
  }
  return e.notes;
}

export function setCachedNotes(userId: string, notes: IUserMemoryNote[]): void {
  store.set(userId, { notes, expiresAt: Date.now() + TTL_MS });
  evict();
}

export function invalidateUser(userId: string): void {
  if (store.delete(userId)) {
    logger.debug({ userId }, "memoryCache: invalidated");
  }
}

export function invalidateAll(): void {
  store.clear();
}
