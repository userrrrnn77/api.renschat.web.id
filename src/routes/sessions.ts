// src/routes/sessions.ts

import { Router } from "express";
import {
  listSessions,
  createSession,
  getSession,
  patchSession,
  deleteSession,
} from "../controllers/sessionsController.js";
import {
  postMessage,
  regenerateMessage,
  respondClarification,
  stopTurn,
  getTurn,
  replayTurn,
} from "../controllers/messagesController.js";
import {
  upsertMessageFeedback,
  withdrawMessageFeedback,
  getMessageFeedback,
} from "../controllers/feedbackController.js";
import { messageLimiter } from "../middleware/rateLimit.js";

export const sessionsRouter = Router();

sessionsRouter.get("/", listSessions);
sessionsRouter.post("/", createSession);
sessionsRouter.get("/:id", getSession);
sessionsRouter.get("/:id/turns/:requestId", getTurn);
sessionsRouter.get("/:id/turns/:requestId/events", replayTurn);
sessionsRouter.post("/:id/turns/:requestId/stop", stopTurn);
sessionsRouter.patch("/:id", patchSession);
sessionsRouter.delete("/:id", deleteSession);
sessionsRouter.post("/:id/messages", messageLimiter, postMessage);
sessionsRouter.post(
  "/:id/messages/:msgId/regenerate",
  messageLimiter,
  regenerateMessage,
);
sessionsRouter.put(
  "/:id/messages/:msgId/feedback",
  messageLimiter,
  upsertMessageFeedback,
);
sessionsRouter.delete(
  "/:id/messages/:msgId/feedback",
  messageLimiter,
  withdrawMessageFeedback,
);
sessionsRouter.get("/:id/messages/:msgId/feedback", getMessageFeedback);
sessionsRouter.post("/:id/respond", messageLimiter, respondClarification);
