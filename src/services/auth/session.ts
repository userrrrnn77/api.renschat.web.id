import { Types } from "mongoose";
import { AuthSessionModel } from "../../models/AuthSession.js";
import { UserModel } from "../../models/User.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import {
  generateRefreshToken,
  hashRefreshToken,
  signAccessToken,
} from "./tokens.js";
import {
  ACCESS_TTL_SEC,
  setRevokedSession,
  setUserDisabled,
  setUserRevokedBefore,
} from "./revocation.js";

const REFRESH_TTL_MS = env.AUTH_REFRESH_TTL_SECONDS * 1000;
const GRACE_MS = env.AUTH_REFRESH_GRACE_SECONDS * 1000;

export interface SessionMeta {
  deviceLabel?: string;
  userAgent?: string;
}

export interface SessionCredentials {
  sessionId: string;
  userId: string;
  accessToken: string;
  refreshToken: string;
}

export async function createSession(
  userId: Types.ObjectId,
  meta: SessionMeta,
): Promise<SessionCredentials> {
  const refreshToken = generateRefreshToken();
  const refreshHash = hashRefreshToken(refreshToken);
  const now = new Date();
  const refreshExpiresAt = new Date(now.getTime() + REFRESH_TTL_MS);

  const session = await AuthSessionModel.create({
    userId,
    ...(meta.deviceLabel !== undefined
      ? { deviceLabel: meta.deviceLabel }
      : {}),
    ...(meta.userAgent !== undefined
      ? { userAgent: meta.userAgent.slice(0, 256) }
      : {}),
    currentRefreshHash: refreshHash,
    accessVersion: 1,
    lastUsedAt: now,
    refreshExpiresAt,
  });

  const accessToken = await signAccessToken(
    userId.toString(),
    String(session._id),
    1,
  );

  return {
    sessionId: String(session._id),
    userId: userId.toString(),
    accessToken,
    refreshToken,
  };
}

export type RotateResult =
  | {
      kind: "rotated";
      accessToken: string;
      refreshToken: string;
      sessionId: string;
      setRefreshCookie: true;
    }
  | {
      kind: "grace";
      accessToken: string;
      sessionId: string;
      setRefreshCookie: false;
    }
  | { kind: "reuse-detected" }
  | { kind: "not-found" };

export async function rotateRefreshToken(
  incomingRefresh: string,
): Promise<RotateResult> {
  const hash = hashRefreshToken(incomingRefresh);
  const now = new Date();

  const session = await AuthSessionModel.findOne({
    $or: [{ currentRefreshHash: hash }, { previousRefreshHash: hash }],
    revokedAt: { $exists: false },
  }).lean();

  if (!session) return { kind: "not-found" };
  if (session.refreshExpiresAt.getTime() <= now.getTime()) {
    return { kind: "not-found" };
  }

  const user = await UserModel.findById(session.userId)
    .select({ disabled: 1 })
    .lean();
  if (!user || user.disabled) {
    await revokeSession(session._id, "user_disabled");
    return { kind: "not-found" };
  }

  if (session.currentRefreshHash === hash) {
    const newRefresh = generateRefreshToken();
    const newHash = hashRefreshToken(newRefresh);
    const newExpires = new Date(now.getTime() + REFRESH_TTL_MS);
    const graceUntil = new Date(now.getTime() + GRACE_MS);

    const updated = await AuthSessionModel.findOneAndUpdate(
      {
        _id: session._id,
        currentRefreshHash: hash,
        revokedAt: { $exists: false },
      },
      {
        $set: {
          currentRefreshHash: newHash,
          previousRefreshHash: hash,
          previousValidUntil: graceUntil,
          lastUsedAt: now,
          refreshExpiresAt: newExpires,
        },
      },
      { returnDocument: "after" },
    ).lean();

    if (!updated) {
      // Race: another request rotated first. Re-dispatch to grace/reuse path.
      return rotateRefreshToken(incomingRefresh);
    }

    const accessToken = await signAccessToken(
      String(updated.userId),
      String(updated._id),
      updated.accessVersion,
    );
    return {
      kind: "rotated",
      accessToken,
      refreshToken: newRefresh,
      sessionId: String(updated._id),
      setRefreshCookie: true,
    };
  }

  if (
    session.previousRefreshHash === hash &&
    session.previousValidUntil &&
    session.previousValidUntil.getTime() > now.getTime()
  ) {
    await AuthSessionModel.updateOne(
      { _id: session._id },
      { $set: { lastUsedAt: now } },
    );
    const accessToken = await signAccessToken(
      String(session.userId),
      String(session._id),
      session.accessVersion,
    );
    return {
      kind: "grace",
      accessToken,
      sessionId: String(session._id),
      setRefreshCookie: false,
    };
  }

  // Previous-hash outside grace → reuse attempt
  await revokeSession(session._id, "refresh_reuse_detected");
  logger.warn(
    { sessionId: String(session._id), userId: String(session.userId) },
    "auth: refresh token reuse detected; session revoked",
  );
  return { kind: "reuse-detected" };
}

export async function revokeSession(
  sessionId: Types.ObjectId | string,
  reason: string,
): Promise<void> {
  const sid = typeof sessionId === "string" ? sessionId : String(sessionId);
  await AuthSessionModel.updateOne(
    { _id: sessionId, revokedAt: { $exists: false } },
    { $set: { revokedAt: new Date(), revokedReason: reason } },
  );
  await setRevokedSession(sid, ACCESS_TTL_SEC);
}

export async function revokeAllForUser(
  userId: Types.ObjectId | string,
  reason: string,
): Promise<void> {
  const uid = typeof userId === "string" ? userId : String(userId);
  const now = Date.now();
  await setUserRevokedBefore(uid, now);

  const sessions = await AuthSessionModel.find({
    userId,
    revokedAt: { $exists: false },
  })
    .select({ _id: 1 })
    .lean();

  for (const s of sessions) {
    await setRevokedSession(String(s._id), ACCESS_TTL_SEC);
  }

  await AuthSessionModel.updateMany(
    { userId, revokedAt: { $exists: false } },
    { $set: { revokedAt: new Date(now), revokedReason: reason } },
  );
}

export async function disableUser(
  userId: Types.ObjectId | string,
  reason: string,
): Promise<void> {
  const uid = typeof userId === "string" ? userId : String(userId);
  await UserModel.updateOne({ _id: userId }, { $set: { disabled: true } });
  await setUserDisabled(uid, env.AUTH_REFRESH_TTL_SECONDS);
  await revokeAllForUser(uid, reason);
}
