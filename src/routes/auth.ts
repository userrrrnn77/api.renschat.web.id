// src/routes/auth.ts

import { Router } from "express";
import { authLimiter } from "../middleware/rateLimit.js";
import { requireAuth } from "../middleware/auth.js";
import {
  register,
  login,
  logout,
  logoutAll,
  refresh,
  me,
  googleStart,
  googleCallback,
} from "../controllers/authController.js";

export const authRouter = Router();

authRouter.post("/register", authLimiter, register);
authRouter.post("/login", authLimiter, login);
authRouter.post("/refresh", authLimiter, refresh);
authRouter.post("/logout", logout);
authRouter.post("/logout-all", requireAuth, logoutAll);
authRouter.get("/me", requireAuth, me);

// Google OAuth
authRouter.get("/google", authLimiter, googleStart);
authRouter.get("/google/callback", authLimiter, googleCallback);
