import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { isRedisReady, redisClient } from "../../config/redis.js";
import { UserModel } from "../../models/User.js";

const REVOKED_SESSION_PREFIX = "auth:revoked:sid:";
const DISABLED_USER_PREFIX = "auth:disabled:uid:";
const REVOKED_BEFORE_PREFIX = "auth:revoked-before:uid:";
const OK_CACHE_PREFIX = "auth:ok:sid:";

export const ACCESS_TTL_SEC = env.AUTH_ACCESS_TTL_SECONDS;
const REFRESH_TTL_SEC = env.AUTH_REFRESH_TTL_SECONDS;
const OK_TTL_SEC = env.AUTH_CACHE_TTL_SECONDS;

export async function setRevokedSession(
  sid: string,
  ttlSec: number,
): Promise<void> {
  if (!isRedisReady()) return;
  try {
    await redisClient.set(`${REVOKED_SESSION_PREFIX}${sid}`, "1", "EX", ttlSec);
    await redisClient.del(`${OK_CACHE_PREFIX}${sid}`);
  } catch (err) {
    logger.debug({ err }, "auth: set revoked session failed");
  }
}

export async function isSessionRevoked(sid: string): Promise<boolean> {
  if (!isRedisReady()) return false;
  try {
    const v = await redisClient.get(`${REVOKED_SESSION_PREFIX}${sid}`);
    return v === "1";
  } catch {
    return false;
  }
}

export async function setUserRevokedBefore(
  uid: string,
  tsMs: number,
): Promise<void> {
  if (!isRedisReady()) return;
  try {
    const key = `${REVOKED_BEFORE_PREFIX}${uid}`;
    const existing = await redisClient.get(key);
    const prev = existing ? Number(existing) : 0;
    const next = Math.max(prev, tsMs);
    await redisClient.set(key, String(next), "EX", REFRESH_TTL_SEC);
  } catch (err) {
    logger.debug({ err }, "auth: set revoked-before failed");
  }
}

export async function getUserRevokedBefore(uid: string): Promise<number> {
  if (!isRedisReady()) return 0;
  try {
    const v = await redisClient.get(`${REVOKED_BEFORE_PREFIX}${uid}`);
    return v ? Number(v) : 0;
  } catch {
    return 0;
  }
}

export async function setUserDisabled(
  uid: string,
  ttlSec: number,
): Promise<void> {
  if (!isRedisReady()) return;
  try {
    await redisClient.set(`${DISABLED_USER_PREFIX}${uid}`, "1", "EX", ttlSec);
  } catch (err) {
    logger.debug({ err }, "auth: set disabled user failed");
  }
}

export async function isUserDisabled(uid: string): Promise<boolean> {
  if (isRedisReady()) {
    try {
      const v = await redisClient.get(`${DISABLED_USER_PREFIX}${uid}`);
      if (v === "1") return true;
    } catch {
      // fall through to DB
    }
  }
  try {
    const user = await UserModel.findOne({ _id: uid })
      .select({ disabled: 1 })
      .lean();
    return Boolean(user?.disabled);
  } catch {
    return false;
  }
}

export async function getOkCache(sid: string): Promise<boolean> {
  if (!isRedisReady()) return false;
  try {
    const v = await redisClient.get(`${OK_CACHE_PREFIX}${sid}`);
    return v === "1";
  } catch {
    return false;
  }
}

export async function setOkCache(sid: string): Promise<void> {
  if (!isRedisReady()) return;
  try {
    await redisClient.set(`${OK_CACHE_PREFIX}${sid}`, "1", "EX", OK_TTL_SEC);
  } catch {
    // ignore
  }
}
