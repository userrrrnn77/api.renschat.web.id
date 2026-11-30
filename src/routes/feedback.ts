// backend/src/routes/feedback.ts
import { Router } from "express";
import {
  aggregateFeedbackHandler,
  listFeedbackCases,
} from "../controllers/feedbackController.js";
import { messageLimiter } from "../middleware/rateLimit.js";

export const feedbackRouter = Router();

feedbackRouter.get("/aggregate", messageLimiter, aggregateFeedbackHandler);
feedbackRouter.get("/cases", messageLimiter, listFeedbackCases);
