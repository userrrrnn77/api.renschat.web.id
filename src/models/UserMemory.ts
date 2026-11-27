// src/models/UserMemory.ts
import mongoose, { Schema, Types, type Model } from "mongoose";

export type MemoryScope = "user" | "session";
export type MemorySource = "user" | "system";

export interface IUserMemoryProvenance {
  turnId?: Types.ObjectId;
  messageId?: Types.ObjectId;
  note?: string;
}

export interface IUserMemoryNote {
  id: string;
  topic: string;
  text: string;
  scope: MemoryScope;
  sessionId?: Types.ObjectId | null;
  source: MemorySource;
  provenance?: IUserMemoryProvenance;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  expiresAt?: Date | null;
}

export interface IUserMemory {
  userId: Types.ObjectId;
  notes: IUserMemoryNote[];
  migratedFromSavedNotesV1: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const provenanceSchema = new Schema<IUserMemoryProvenance>(
  {
    turnId: { type: Types.ObjectId, default: undefined },
    messageId: { type: Types.ObjectId, default: undefined },
    note: { type: String, default: undefined },
  },
  { _id: false },
);

const noteSchema = new Schema<IUserMemoryNote>(
  {
    id: { type: String, required: true },
    topic: { type: String, required: true, maxlength: 200 },
    text: { type: String, required: true, maxlength: 4000 },
    scope: { type: String, enum: ["user", "session"], required: true },
    sessionId: { type: Types.ObjectId, ref: "Session", default: null },
    source: { type: String, enum: ["user", "system"], required: true },
    provenance: { type: provenanceSchema, default: undefined },
    version: { type: Number, default: 1, min: 1 },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
    expiresAt: { type: Date, default: null },
  },
  { _id: false },
);

const userMemorySchema = new Schema<IUserMemory>(
  {
    userId: {
      type: Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
    },
    notes: { type: [noteSchema], default: [] },
    migratedFromSavedNotesV1: { type: Boolean, default: false },
  },
  { timestamps: true },
);

userMemorySchema.index({ userId: 1 }, { unique: true });

export const UserMemoryModel: Model<IUserMemory> =
  (mongoose.models.UserMemory as Model<IUserMemory>) ??
  mongoose.model<IUserMemory>("UserMemory", userMemorySchema);
