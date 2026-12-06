// src/models/TokenQuotaDay.ts
import mongoose, { Schema, Types, type Model } from "mongoose";

export interface ITokenQuotaDay {
  userId: Types.ObjectId;
  /** `YYYY-MM-DD` di UTC. */
  dayUTC: string;
  reserved: number;
  settled: number;
  /** Batas harian saat dokumen dibuat. Perubahan env berlaku ke hari berikutnya. */
  limit: number;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<ITokenQuotaDay>(
  {
    userId: { type: Types.ObjectId, ref: "User", required: true },
    dayUTC: { type: String, required: true },
    reserved: { type: Number, default: 0, min: 0 },
    settled: { type: Number, default: 0, min: 0 },
    limit: { type: Number, required: true, min: 0 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

schema.index({ userId: 1, dayUTC: 1 }, { unique: true });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const TokenQuotaDayModel: Model<ITokenQuotaDay> =
  (mongoose.models.TokenQuotaDay as Model<ITokenQuotaDay>) ??
  mongoose.model<ITokenQuotaDay>("TokenQuotaDay", schema);
