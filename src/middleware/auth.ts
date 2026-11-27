// src/middleware/auth.ts

import type { RequestHandler, Response } from "express";
import { Types } from "mongoose";
import { verifyAccessToken, ACCESS_COOKIE } from "../services/auth/tokens.js";
import { AuthSessionModel } from "../models/AuthSession.js";
import { UserModel } from "../models/User.js";
import {
  getOkCache,
  getUserRevokedBefore,
  isSessionRevoked,
  isUserDisabled,
  setOkCache,
  setRevokedSession,
  ACCESS_TTL_SEC,
} from "../services/auth/revocation.js";
import { AppError } from "./error.js";

export const requireAuth: RequestHandler = async (req, res, next) => {
  const token = (req.cookies as Record<string, string | undefined>)[
    ACCESS_COOKIE
  ];
  if (!token) {
    next(AppError.unauthorized("Missing auth cookie"));
    return;
  }

  try {
    const payload = await verifyAccessToken(token);
    if (!Types.ObjectId.isValid(payload.sub)) throw new Error("bad id");

    if (await isUserDisabled(payload.sub)) {
      next(AppError.unauthorized("Account disabled"));
      return;
    }

    const revokedBefore = await getUserRevokedBefore(payload.sub);
    if (payload.iat > 0 && payload.iat < revokedBefore) {
      next(AppError.unauthorized("Token revoked"));
      return;
    }

    if (payload.legacy === true) {
      const exists = await UserModel.exists({ _id: payload.sub });
      if (!exists) throw new Error("user gone");
      res.locals.userId = new Types.ObjectId(payload.sub);
      res.locals.sessionId = null;
      next();
      return;
    }

    const sid = payload.sid;
    if (await isSessionRevoked(sid)) {
      next(AppError.unauthorized("Session revoked"));
      return;
    }

    if (!(await getOkCache(sid))) {
      const session = await AuthSessionModel.findOne({
        _id: sid,
        userId: payload.sub,
        revokedAt: { $exists: false },
      })
        .select({ accessVersion: 1 })
        .lean();
      if (!session) {
        await setRevokedSession(sid, ACCESS_TTL_SEC);
        next(AppError.unauthorized("Session not found"));
        return;
      }
      if (session.accessVersion !== payload.ver) {
        next(AppError.unauthorized("Token version mismatch"));
        return;
      }
      await setOkCache(sid);
    }

    res.locals.userId = new Types.ObjectId(payload.sub);
    res.locals.sessionId = sid;
    next();
  } catch {
    next(AppError.unauthorized("Invalid or expired token"));
  }
};

export function getUserId(res: Response): Types.ObjectId {
  return res.locals.userId as Types.ObjectId;
}

export function getSessionId(res: Response): string | null {
  return (res.locals.sessionId as string | undefined) ?? null;
}
