// src/controllers/authController.ts

import type { Request, Response } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { UserModel } from "../models/User.js";
import { AppError } from "../middleware/error.js";
import { getUserId } from "../middleware/auth.js";
import {
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  ACCESS_COOKIE_MAX_AGE_MS,
  REFRESH_COOKIE_MAX_AGE_MS,
  verifyAccessToken,
} from "../services/auth/tokens.js";
import {
  createSession,
  rotateRefreshToken,
  revokeSession,
  revokeAllForUser,
} from "../services/auth/session.js";
import {
  generatePkce,
  buildAuthUrl,
  createStateToken,
  verifyStateToken,
  exchangeCode,
  verifyIdToken,
  linkOrCreateUser,
} from "../services/auth/google.js";
import { closeAllForUser } from "../services/workspace/lifecycle.js";
import { logger } from "../config/logger.js";
import { Types } from "mongoose";

const RegisterBody = z.object({
  email: z.string().email().toLowerCase().trim(),
  password: z.string().min(8).max(128),
  name: z.string().min(1).max(80).trim(),
  timezone: z.string().min(1).max(64).optional(),
});

const LoginBody = z.object({
  email: z.string().email().toLowerCase().trim(),
  password: z.string().min(1).max(128),
});

function setAccessCookie(res: Response, token: string): void {
  res.cookie(ACCESS_COOKIE, token, {
    httpOnly: true,
    secure: env.NODE_ENV === "production",
    sameSite: env.NODE_ENV === "production" ? "none" : "lax",
    maxAge: ACCESS_COOKIE_MAX_AGE_MS,
    path: "/",
  });
}

function setRefreshCookie(res: Response, token: string): void {
  res.cookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: env.NODE_ENV === "production",
    sameSite: env.NODE_ENV === "production" ? "none" : "lax",
    maxAge: REFRESH_COOKIE_MAX_AGE_MS,
    path: "/api/auth",
  });
}

function clearAuthCookies(res: Response): void {
  res.clearCookie(ACCESS_COOKIE, { path: "/" });
  res.clearCookie(REFRESH_COOKIE, { path: "/api/auth" });
}

function readUserAgent(req: Request): string | undefined {
  const ua = req.headers["user-agent"];
  return typeof ua === "string" ? ua : undefined;
}

interface PublicUserInput {
  _id: unknown;
  email: string;
  name: string;
  timezone: string;
  avatarUrl?: string | null;
  authProviders?: string[] | null;
}

function publicUser(u: PublicUserInput) {
  return {
    id: String(u._id),
    email: u.email,
    name: u.name,
    timezone: u.timezone,
    ...(u.avatarUrl ? { avatarUrl: u.avatarUrl } : {}),
    ...(u.authProviders ? { authProviders: u.authProviders } : {}),
  };
}

export async function register(req: Request, res: Response): Promise<void> {
  const body = RegisterBody.parse(req.body);

  const exists = await UserModel.exists({ email: body.email });
  if (exists) throw AppError.conflict("Email already registered");

  const passwordHash = await Bun.password.hash(body.password, {
    algorithm: "argon2id",
  });

  const user = await UserModel.create({
    email: body.email,
    passwordHash,
    name: body.name,
    timezone: body.timezone ?? env.DEFAULT_TIMEZONE,
    authProviders: ["password"],
  });

  const userAgent = readUserAgent(req);
  const session = await createSession(user._id, {
    ...(userAgent !== undefined ? { userAgent } : {}),
  });
  setAccessCookie(res, session.accessToken);
  setRefreshCookie(res, session.refreshToken);

  res.status(201).json(publicUser(user));
}

export async function login(req: Request, res: Response): Promise<void> {
  const body = LoginBody.parse(req.body);

  const user = await UserModel.findOne({ email: body.email });
  if (!user || !user.passwordHash)
    throw AppError.unauthorized("Invalid credentials");

  const ok = await Bun.password.verify(body.password, user.passwordHash);
  if (!ok) throw AppError.unauthorized("Invalid credentials");

  const userAgent = readUserAgent(req);
  const session = await createSession(user._id, {
    ...(userAgent !== undefined ? { userAgent } : {}),
  });
  setAccessCookie(res, session.accessToken);
  setRefreshCookie(res, session.refreshToken);

  res.json(publicUser(user));
}

export async function logout(req: Request, res: Response): Promise<void> {
  const token = (req.cookies as Record<string, string | undefined>)[
    ACCESS_COOKIE
  ];
  if (token) {
    try {
      const payload = await verifyAccessToken(token);
      if (payload.legacy !== true) {
        await revokeSession(payload.sid, "user_logout");
        // Phase 1 — SCOPE logout = SELURUH AKUN untuk workspace.
        //
        // Implementasi logout existing bersifat per-auth-session, dan
        // Workspace dikunci oleh (userId, sessionId) — bukan auth-sid.
        // Pemetaan auth-session → chat-session tidak disimpan, jadi
        // tidak mungkin memilah workspace mana yang "milik" auth
        // session yang sedang logout. Sebagai gantinya, SEMUA workspace
        // aktif milik user ditutup. Bila scope per-auth-session
        // dibutuhkan di fase berikutnya, tambahkan field
        // `authSessionId` ke Workspace dan isi saat lazy create.
        if (env.WORKSPACE_ENABLED && Types.ObjectId.isValid(payload.sub)) {
          try {
            await closeAllForUser(new Types.ObjectId(payload.sub), "logout");
          } catch (err) {
            logger.warn({ err }, "closeAllForUser on logout failed");
          }
        }
      }
    } catch {
      // best-effort revocation
    }
  }
  clearAuthCookies(res);
  res.status(204).end();
}

export async function logoutAll(_req: Request, res: Response): Promise<void> {
  const userId = getUserId(res);
  await revokeAllForUser(userId, "user_logout_all");
  // Phase 1 — logoutAll secara eksplisit menutup seluruh workspace user.
  if (env.WORKSPACE_ENABLED) {
    try {
      await closeAllForUser(userId, "logout");
    } catch (err) {
      logger.warn({ err }, "closeAllForUser on logoutAll failed");
    }
  }
  clearAuthCookies(res);
  res.status(204).end();
}

export async function refresh(req: Request, res: Response): Promise<void> {
  const token = (req.cookies as Record<string, string | undefined>)[
    REFRESH_COOKIE
  ];
  if (!token) {
    clearAuthCookies(res);
    res.status(401).json({ error: "missing_refresh_token" });
    return;
  }

  const result = await rotateRefreshToken(token);
  if (result.kind === "not-found" || result.kind === "reuse-detected") {
    clearAuthCookies(res);
    res.status(401).json({ error: "invalid_refresh_token" });
    return;
  }

  setAccessCookie(res, result.accessToken);
  if (result.setRefreshCookie) {
    setRefreshCookie(res, result.refreshToken);
  }
  res.status(204).end();
}

export async function me(_req: Request, res: Response): Promise<void> {
  const user = await UserModel.findById(getUserId(res)).lean();
  if (!user) throw AppError.unauthorized();
  res.json(publicUser(user));
}

// ── Google OAuth ───────────────────────────────────────────────────────────

const STATE_COOKIE = "renschat_google_state";

export async function googleStart(_req: Request, res: Response): Promise<void> {
  if (!env.GOOGLE_AUTH_ENABLED) throw AppError.notFound();

  const { verifier, challenge, nonce, state } = generatePkce();
  const stateToken = await createStateToken(state, nonce, verifier);

  res.cookie(STATE_COOKIE, stateToken, {
    httpOnly: true,
    secure: env.NODE_ENV === "production",
    sameSite: env.NODE_ENV === "production" ? "none" : "lax",
    maxAge: 10 * 60 * 1000,
    path: "/api/auth/google",
  });

  const url = await buildAuthUrl(state, challenge, nonce);
  res.redirect(url);
}

export async function googleCallback(
  req: Request,
  res: Response,
): Promise<void> {
  if (!env.GOOGLE_AUTH_ENABLED) throw AppError.notFound();

  const { code, state, error } = req.query;
  const postLogin =
    env.GOOGLE_POST_LOGIN_REDIRECT || `${env.CLIENT_ORIGIN[0]}/`;

  if (error || !code || typeof code !== "string") {
    res.redirect(`${postLogin}login?error=google_failed`);
    return;
  }

  const stateToken = req.cookies[STATE_COOKIE];
  res.clearCookie(STATE_COOKIE, { path: "/api/auth/google" });

  if (!stateToken) {
    res.redirect(`${postLogin}login?error=state_missing`);
    return;
  }

  try {
    const parsedState = await verifyStateToken(stateToken);
    if (parsedState.state !== state) {
      throw new Error("State mismatch");
    }

    const idToken = await exchangeCode(code, parsedState.verifier);
    const payload = await verifyIdToken(idToken, parsedState.nonce);
    const user = await linkOrCreateUser(payload);

    const userAgent = readUserAgent(req);
    const session = await createSession(user._id, {
      ...(userAgent !== undefined ? { userAgent } : {}),
    });
    setAccessCookie(res, session.accessToken);
    setRefreshCookie(res, session.refreshToken);

    res.redirect(postLogin);
  } catch (err) {
    res.redirect(`${postLogin}login?error=google_failed`);
  }
}
