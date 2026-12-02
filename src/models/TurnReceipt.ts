// src/models/TurnReceipt.ts

import mongoose, { Schema, Types, type Model } from "mongoose";

export type RunState =
  | "queued"
  | "running"
  | "stopping"
  | "done"
  | "aborted"
  | "error"
  | "interrupted";
export interface RunEvent {
  state?: RunState;
  type?: "research.progress";
  payload?: unknown;
  at: Date;
}
interface TurnReceipt {
  state?: RunState;
  leaseUntil?: Date;
  owner?: string;
  events?: RunEvent[];
  _id: string;
  sessionId: Types.ObjectId;
  fingerprint: string;
  userMessageId: Types.ObjectId;
  assistantId: Types.ObjectId;
}

const schema = new Schema<TurnReceipt>(
  {
    _id: { type: String, required: true },
    sessionId: { type: Schema.Types.ObjectId, required: true, index: true },
    fingerprint: { type: String, required: true },
    state: String,
    owner: String,
    leaseUntil: Date,
    events: {
      type: [new Schema({ state: String, at: Date, type: { type: String }, payload: Schema.Types.Mixed }, { _id: false })],
      default: undefined,
    },
    userMessageId: { type: Schema.Types.ObjectId, required: true },
    assistantId: { type: Schema.Types.ObjectId, required: true },
  },
  { timestamps: true },
);

export const TurnReceiptModel =
  (mongoose.models.TurnReceipt as Model<TurnReceipt> | undefined) ??
  mongoose.model<TurnReceipt>("TurnReceipt", schema);
