// src/services/chat/turnSlots.ts

import { randomUUID } from "node:crypto";
import type { Types } from "mongoose";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { isRedisReady, redisClient } from "../../config/redis.js";
import { AppError } from "../../middleware/error.js";
import { recordSlotDecision, slotReleased } from "../metrics/metrics.js";

const GLOBAL_KEY = "turn:slots:global";
const USER_KEY = (userId: string) => `turn:slots:user:${userId}`;
const OWNER_KEY = (turnKey: string) => `turn:slots:owner:${turnKey}`;

const RESERVE_SCRIPT = `
-- KEYS[1]=global, KEYS[2]=user, KEYS[3]=ownerKey
-- ARGV[1]=nowMs, ARGV[2]=ttlMs, ARGV[3]=maxGlobal, ARGV[4]=maxUser, ARGV[5]=turnKey, ARGV[6]=owner
local now = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local maxGlobal = tonumber(ARGV[3])
local maxUser = tonumber(ARGV[4])
local turnKey = ARGV[5]
local owner = ARGV[6]

redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)

local existing = redis.call('ZSCORE', KEYS[2], turnKey)
if existing then
  local expiry = now + ttl
  redis.call('ZADD', KEYS[1], expiry, turnKey)
  redis.call('ZADD', KEYS[2], expiry, turnKey)
  redis.call('SET', KEYS[3], owner, 'PX', ttl)
  return {'replayed', redis.call('ZCARD', KEYS[2]), redis.call('ZCARD', KEYS[1])}
end

local userCount = redis.call('ZCARD', KEYS[2])
local globalCount = redis.call('ZCARD', KEYS[1])

if globalCount >= maxGlobal or userCount >= maxUser then
  return {'rejected', userCount, globalCount}
end

local expiry = now + ttl
redis.call('ZADD', KEYS[1], expiry, turnKey)
redis.call('ZADD', KEYS[2], expiry, turnKey)
redis.call('SET', KEYS[3], owner, 'PX', ttl)
return {'ok', userCount + 1, globalCount + 1}
`;

const RENEW_SCRIPT = `
-- KEYS[1]=global, KEYS[2]=user, KEYS[3]=ownerKey
-- ARGV[1]=nowMs, ARGV[2]=ttlMs, ARGV[3]=turnKey, ARGV[4]=owner
local now = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local turnKey = ARGV[3]
local owner = ARGV[4]

local existingOwner = redis.call('GET', KEYS[3])
if not existingOwner or existingOwner ~= owner then
  return 0
end
local expiry = now + ttl
redis.call('ZADD', KEYS[1], expiry, turnKey)
redis.call('ZADD', KEYS[2], expiry, turnKey)
redis.call('SET', KEYS[3], owner, 'PX', ttl)
return 1
`;

const RELEASE_SCRIPT = `
-- KEYS[1]=global, KEYS[2]=user, KEYS[3]=ownerKey
-- ARGV[1]=turnKey, ARGV[2]=owner
local existingOwner = redis.call('GET', KEYS[3])
if not existingOwner or existingOwner ~= ARGV[2] then
  return 0
end
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('DEL', KEYS[3])
return 1
`;

interface MemoryEntry {
  userId: string;
  owner: string;
  expiry: number;
}
const memorySlots = new Map<string, MemoryEntry>();

function memCleanup(now: number): void {
  for (const [key, entry] of memorySlots) {
    if (entry.expiry <= now) memorySlots.delete(key);
  }
}

function memCounts(userId: string): { user: number; global: number } {
  let user = 0;
  let global = 0;
  for (const entry of memorySlots.values()) {
    global += 1;
    if (entry.userId === userId) user += 1;
  }
  return { user, global };
}

export interface TurnSlotHandle {
  turnKey: string;
  userId: string;
  owner: string;
  replayed: boolean;
  activeUser: number;
  activeGlobal: number;
  renew: () => Promise<boolean>;
  release: () => Promise<void>;
}

export interface TurnSlotError extends AppError {
  retryAfterSec: number;
  activeUser: number;
  activeGlobal: number;
  maxUser: number;
  maxGlobal: number;
}

/**
 * Reservasi slot eksekusi secara atomik (per user + global). Keputusan
 * diambil SEBELUM kerja mahal / SSE dimulai. Jika Redis siap, dipakai
 * script Lua atomik; kalau tidak, fallback ke memori proses.
 *
 * Replay (turnKey sudah punya slot aktif) TIDAK menambah hitungan
 * aktif — `replayed: true` pada hasil dan owner di-refresh ke caller
 * sekarang agar lease dapat diperpanjang/dilepas oleh pemilik baru.
 *
 * `TURN_SLOT_USER_MAX` dan `TURN_SLOT_GLOBAL_MAX` dihormati sebagai
 * batas konfigurable. Pelanggaran → AppError 429 `TURN_SLOT_REJECTED`
 * dengan properti `retryAfterSec` dan metrik aktif saat penolakan.
 */
export async function reserveTurnSlot(
  userId: Types.ObjectId | string,
  turnKey: string,
): Promise<TurnSlotHandle> {
  const userIdStr = String(userId);
  const owner = randomUUID();
  const now = Date.now();
  const ttl = Math.max(1_000, env.TURN_SLOT_TTL_MS);
  const maxUser = Math.max(1, env.TURN_SLOT_USER_MAX);
  const maxGlobal = Math.max(1, env.TURN_SLOT_GLOBAL_MAX);

  let outcome: "ok" | "replayed" | "rejected" = "rejected";
  let userCount = 0;
  let globalCount = 0;
  let usedRedis = false;

  if (isRedisReady()) {
    try {
      const res = (await redisClient.eval(
        RESERVE_SCRIPT,
        3,
        GLOBAL_KEY,
        USER_KEY(userIdStr),
        OWNER_KEY(turnKey),
        String(now),
        String(ttl),
        String(maxGlobal),
        String(maxUser),
        turnKey,
        owner,
      )) as [string, number, number];
      outcome = res[0] as "ok" | "replayed" | "rejected";
      userCount = Number(res[1] ?? 0);
      globalCount = Number(res[2] ?? 0);
      usedRedis = true;
    } catch (err) {
      logger.warn({ err }, "redis slot reserve failed; falling back to memory");
    }
  }

  if (!usedRedis) {
    memCleanup(now);
    const existing = memorySlots.get(turnKey);
    if (existing && existing.expiry > now) {
      existing.owner = owner;
      existing.expiry = now + ttl;
      outcome = "replayed";
      const counts = memCounts(userIdStr);
      userCount = counts.user;
      globalCount = counts.global;
    } else {
      const counts = memCounts(userIdStr);
      if (counts.global >= maxGlobal || counts.user >= maxUser) {
        outcome = "rejected";
        userCount = counts.user;
        globalCount = counts.global;
      } else {
        memorySlots.set(turnKey, {
          userId: userIdStr,
          owner,
          expiry: now + ttl,
        });
        outcome = "ok";
        userCount = counts.user + 1;
        globalCount = counts.global + 1;
      }
    }
  }

  recordSlotDecision({
    outcome,
    scope:
      outcome === "rejected"
        ? userCount >= maxUser
          ? "user"
          : "global"
        : "none",
    backend: usedRedis ? "redis" : "memory",
    globalCount,
  });

  if (outcome === "rejected") {
    const retryAfterSec = Math.max(1, Math.ceil(ttl / 1000 / 2));
    const err = new AppError(
      "TURN_SLOT_REJECTED",
      429,
      "Too many concurrent turns for this user or globally",
    ) as TurnSlotError;
    err.retryAfterSec = retryAfterSec;
    err.activeUser = userCount;
    err.activeGlobal = globalCount;
    err.maxUser = maxUser;
    err.maxGlobal = maxGlobal;
    throw err;
  }

  const renew = async (): Promise<boolean> => {
    const now2 = Date.now();
    const expiry = now2 + ttl;
    if (isRedisReady()) {
      try {
        const ok = (await redisClient.eval(
          RENEW_SCRIPT,
          3,
          GLOBAL_KEY,
          USER_KEY(userIdStr),
          OWNER_KEY(turnKey),
          String(now2),
          String(ttl),
          turnKey,
          owner,
        )) as number;
        if (Number(ok) === 1) return true;
      } catch (err) {
        logger.warn({ err }, "redis slot renew failed");
      }
    }
    const entry = memorySlots.get(turnKey);
    if (!entry || entry.owner !== owner) return false;
    entry.expiry = expiry;
    return true;
  };

  let releasedOnce = false;
  const release = async (): Promise<void> => {
    if (!releasedOnce && outcome !== "replayed") {
      releasedOnce = true;
      slotReleased();
    }
    if (isRedisReady()) {
      try {
        await redisClient.eval(
          RELEASE_SCRIPT,
          3,
          GLOBAL_KEY,
          USER_KEY(userIdStr),
          OWNER_KEY(turnKey),
          turnKey,
          owner,
        );
      } catch (err) {
        logger.warn({ err }, "redis slot release failed");
      }
    }
    const entry = memorySlots.get(turnKey);
    if (entry && entry.owner === owner) memorySlots.delete(turnKey);
  };

  return {
    turnKey,
    userId: userIdStr,
    owner,
    replayed: outcome === "replayed",
    activeUser: userCount,
    activeGlobal: globalCount,
    renew,
    release,
  };
}

/**
 * Observability + test helper. Mengembalikan jumlah slot aktif dari
 * sumber yang sama dengan yang dipakai reservasi. Ambil dari Redis
 * bila siap; kalau tidak, hitung dari memori proses.
 */
export async function getActiveSlotCounts(userId: string): Promise<{
  user: number;
  global: number;
}> {
  if (isRedisReady()) {
    try {
      const activeAfter = `(${Date.now()}`;

      const [user, global] = await Promise.all([
        redisClient.zcount(USER_KEY(userId), activeAfter, "+inf"),
        redisClient.zcount(GLOBAL_KEY, activeAfter, "+inf"),
      ]);
      return { user, global };
    } catch (err) {
      logger.warn({ err }, "redis slot count failed; using memory");
    }
  }
  memCleanup(Date.now());
  return memCounts(userId);
}

/**
 * Helper untuk jalur non-receipt (mis. regenerate tanpa requestId):
 * reservasi slot, jalankan fungsi, perpanjang lease di latar, dan
 * lepas pada penyelesaian (sukses/gagal/abort). Penggunaan:
 *   await withManagedSlot(userId, `regen:${messageId}`, () => runTurn(...))
 */
export async function withManagedSlot<T>(
  userId: Types.ObjectId | string,
  turnKey: string,
  fn: (slot: TurnSlotHandle) => Promise<T>,
): Promise<T> {
  const slot = await reserveTurnSlot(userId, turnKey);
  return withReservedSlot(slot, fn);
}

export async function withReservedSlot<T>(
  slot: TurnSlotHandle,
  fn: (slot: TurnSlotHandle) => Promise<T>,
): Promise<T> {
  let renewal: Promise<void> | undefined;
  const heartbeat = setInterval(
    () => {
      if (!renewal) {
        renewal = slot
          .renew()
          .then(
            (ok) => {
              // Phase 7 — renewal failure while the turn is still
              // running means the process no longer owns this slot.
              // Another turn may claim it, so the effective concurrent
              // turns can exceed the configured limit. The turn is not
              // cancelled (receipt, cancel, and slot release remain
              // intact); the loss is logged and surfaced as a metric
              // so alerts.yml / log-based monitoring can react.
              if (!ok) {
                logger.warn(
                  {
                    metric: "turn.slot.renewal.lost",
                    turnKey: slot.turnKey,
                    userId: slot.userId,
                    owner: slot.owner,
                  },
                  "turn slot renewal lost while turn still running",
                );
              }
            },
            (err) => {
              logger.warn(
                {
                  err,
                  metric: "turn.slot.renewal.error",
                  turnKey: slot.turnKey,
                  userId: slot.userId,
                },
                "turn slot renewal threw",
              );
            },
          )
          .finally(() => {
            renewal = undefined;
          });
      }
    },
    Math.max(500, env.TURN_SLOT_HEARTBEAT_MS),
  );
  heartbeat.unref?.();
  try {
    return await fn(slot);
  } finally {
    clearInterval(heartbeat);
    await renewal;
    await slot.release().catch(() => {});
  }
}

export function isTurnSlotError(err: unknown): err is TurnSlotError {
  return (
    err instanceof AppError &&
    err.code === "TURN_SLOT_REJECTED" &&
    typeof (err as TurnSlotError).retryAfterSec === "number"
  );
}

// Test-only: bersihkan state memori.
export function _resetMemorySlotsForTest(): void {
  memorySlots.clear();
}
