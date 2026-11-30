// backend/src/models/MessageFeedback.ts
import mongoose, { Schema, Types, type Model } from "mongoose";

export const FEEDBACK_RATINGS = ["up", "down"] as const;
export type FeedbackRating = (typeof FEEDBACK_RATINGS)[number];

export const FEEDBACK_REASONS = [
  "wrong_context",
  "code_broke",
  "factual_error",
  "format_mismatch",
  "other",
] as const;
export type FeedbackReason = (typeof FEEDBACK_REASONS)[number];

export interface IMessageFeedback {
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  messageId: Types.ObjectId;
  /** Snapshot runId (Phase 1) saat feedback ditulis. */
  runId: string;
  rating: FeedbackRating;
  reason?: FeedbackReason;
  note?: string;
  /** Snapshot prompt version dari RunVersion pada saat feedback ditulis. */
  promptVersion?: string;
  /** Snapshot jenis tugas (dari blok/message). Lihat services/feedback. */
  taskCategory?: string;
  /** True bila assistant message ini di-regenerate sesudah feedback ditulis. */
  regeneratedOriginal: boolean;
  /** ID assistant message yang menggantikan lewat regenerate. */
  supersededBy?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const feedbackSchema = new Schema<IMessageFeedback>(
  {
    userId: { type: Types.ObjectId, ref: "User", required: true },
    sessionId: { type: Types.ObjectId, ref: "Session", required: true },
    messageId: { type: Types.ObjectId, required: true },
    runId: { type: String, required: true },
    rating: { type: String, enum: FEEDBACK_RATINGS, required: true },
    reason: { type: String, enum: FEEDBACK_REASONS, required: false },
    note: { type: String, maxlength: 2000, required: false },
    promptVersion: { type: String, required: false },
    taskCategory: { type: String, required: false },
    regeneratedOriginal: { type: Boolean, default: false, required: true },
    supersededBy: { type: Types.ObjectId, required: false },
  },
  { timestamps: true },
);

// Unique per (user, message): klik berulang menyimpan satu baris.
feedbackSchema.index({ userId: 1, messageId: 1 }, { unique: true });
// GET feedback per message (auth-scoped).
feedbackSchema.index({ messageId: 1 });
// Aggregate per (promptVersion, taskCategory, rating).
feedbackSchema.index({ promptVersion: 1, taskCategory: 1, rating: 1 });
// Query cases user-scoped.
feedbackSchema.index({ userId: 1, createdAt: -1 });

export const MessageFeedbackModel: Model<IMessageFeedback> =
  (mongoose.models.MessageFeedback as Model<IMessageFeedback>) ??
  mongoose.model<IMessageFeedback>("MessageFeedback", feedbackSchema);
