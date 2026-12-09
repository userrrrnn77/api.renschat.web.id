// src/models/TurnReceipt.ts

import mongoose, { Schema, Types, type Model } from "mongoose";
import type { TurnActivity } from "../services/chat/turnActivity.js";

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
  /** Phase 2 — checkpoint metadata aktivitas terbaru; undefined untuk receipt lama. */
  activity?: TurnActivity[];
  _id: string;
  sessionId: Types.ObjectId;
  fingerprint: string;
  userMessageId: Types.ObjectId;
  assistantId: Types.ObjectId;
}

const activitySchema = new Schema<TurnActivity>(
  {
    id: { type: String, required: true },
    order: { type: Number, required: true },
    beforeIndex: { type: Number, required: true },
    kind: {
      type: String,
      enum: ["thinking", "tool", "drafting"],
      required: true,
    },
    state: {
      type: String,
      enum: ["running", "done", "failed", "stopped"],
      required: true,
    },
    durationMs: { type: Number, default: undefined },
    toolName: { type: String, default: undefined },
    publicText: { type: String, default: undefined },
    revision: { type: Number, default: undefined },
    totalDurationMs: { type: Number, default: undefined },
  },
  { _id: false },
);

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
    activity: { type: [activitySchema], default: undefined },
    userMessageId: { type: Schema.Types.ObjectId, required: true },
    assistantId: { type: Schema.Types.ObjectId, required: true },
  },
  { timestamps: true },
);

export const TurnReceiptModel =
  (mongoose.models.TurnReceipt as Model<TurnReceipt> | undefined) ??
  mongoose.model<TurnReceipt>("TurnReceipt", schema);
