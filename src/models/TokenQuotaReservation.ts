// src/models/TokenQuotaReservation.ts
import mongoose, { Schema, Types, type Model } from "mongoose";

export type TokenQuotaReservationStatus = "reserved" | "settled" | "expired";

export interface ITokenQuotaReservation {
  runId: Types.ObjectId;
  userId: Types.ObjectId;
  /** `YYYY-MM-DD` di UTC. */
  dayUTC: string;
  reservedTokens: number;
  /** null saat status="reserved"; angka saat settled/expired. */
  settledTokens: number | null;
  status: TokenQuotaReservationStatus;
  settledAt: Date | null;
  /** Ditandai setelah counter harian sudah di-debit. Cegah double-debit. */
  appliedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
}

const schema = new Schema<ITokenQuotaReservation>(
  {
    runId: { type: Types.ObjectId, required: true },
    userId: { type: Types.ObjectId, ref: "User", required: true },
    dayUTC: { type: String, required: true },
    reservedTokens: { type: Number, required: true, min: 0 },
    settledTokens: { type: Number, default: null },
    status: {
      type: String,
      enum: ["reserved", "settled", "expired"],
      required: true,
      default: "reserved",
    },
    settledAt: { type: Date, default: null },
    appliedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

// Idempotensi turn: satu reservasi per runId.
schema.index({ runId: 1 }, { unique: true });
schema.index({ userId: 1, dayUTC: 1 });
schema.index({ status: 1, createdAt: 1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const TokenQuotaReservationModel: Model<ITokenQuotaReservation> =
  (mongoose.models.TokenQuotaReservation as Model<ITokenQuotaReservation>) ??
  mongoose.model<ITokenQuotaReservation>("TokenQuotaReservation", schema);
