// backend/src/models/MessageRegenerateEvent.ts
import mongoose, { Schema, Types, type Model } from "mongoose";

/**
 * Phase 4 — event regenerate disimpan terpisah dari feedback agar:
 * 1. Regenerate tetap tercatat walau user tidak pernah menekan 👍/👎.
 * 2. Feedback yang sudah ada pada pesan asli tidak hilang saat pesan
 *    dihapus oleh regenerate; relasi dijaga lewat originalMessageId +
 *    newMessageId.
 */
export interface IMessageRegenerateEvent {
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  originalMessageId: Types.ObjectId;
  newMessageId: Types.ObjectId;
  userMessageId: Types.ObjectId;
  at: Date;
}

const schema = new Schema<IMessageRegenerateEvent>(
  {
    userId: { type: Types.ObjectId, ref: "User", required: true },
    sessionId: { type: Types.ObjectId, ref: "Session", required: true },
    originalMessageId: { type: Types.ObjectId, required: true },
    newMessageId: { type: Types.ObjectId, required: true },
    userMessageId: { type: Types.ObjectId, required: true },
    at: { type: Date, required: true },
  },
  { versionKey: false },
);

// Satu regenerate per original message.
schema.index({ originalMessageId: 1 }, { unique: true });
schema.index({ newMessageId: 1 }, { unique: true });
schema.index({ userId: 1, at: -1 });
schema.index({ at: 1 }, { expireAfterSeconds: 2 * 365 * 24 * 60 * 60 });

export const MessageRegenerateEventModel: Model<IMessageRegenerateEvent> =
  (mongoose.models.MessageRegenerateEvent as Model<IMessageRegenerateEvent>) ??
  mongoose.model<IMessageRegenerateEvent>("MessageRegenerateEvent", schema);
