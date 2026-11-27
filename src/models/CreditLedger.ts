// src/models/CreditLedger.ts
import mongoose, { Schema, Types, type Model } from "mongoose";

export type CreditLedgerReason =
  | "donation"
  | "claim"
  | "consume"
  | "refund"
  | "admin";

export type CreditLedgerRefType = "donation" | "job";

export interface ICreditLedgerDelta {
  imageFlux3: number;
  videoCosmos: number;
}

export type CreditLedgerStatus =
  | "reserved"
  | "applying"
  | "applied"
  | "failed";

export interface ICreditLedger {
  userId: Types.ObjectId;
  delta: ICreditLedgerDelta;
  reason: CreditLedgerReason;
  refType: CreditLedgerRefType;
  /** Id dokumen rujukan (DonationEvent / GenerationJob) sebagai string. */
  refId: string;
  /** Phase 10: id operasi idempoten (unique, sparse untuk data lama). */
  operationId?: string;
  /** Phase 10: state machine; default "applied" agar baris lama tetap valid. */
  status?: CreditLedgerStatus;
  /** Phase 10: jalur kredit (mis. credits.imageFlux3). */
  path?: string;
  /** Phase 10: delta bertanda pada `path` (negatif = debit). */
  amount?: number;
  claimedAt?: Date;
  appliedAt?: Date;
  failedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const deltaSchema = new Schema<ICreditLedgerDelta>(
  {
    imageFlux3: { type: Number, default: 0 },
    videoCosmos: { type: Number, default: 0 },
  },
  { _id: false },
);

const creditLedgerSchema = new Schema<ICreditLedger>(
  {
    userId: { type: Types.ObjectId, ref: "User", required: true },
    delta: { type: deltaSchema, required: true },
    reason: {
      type: String,
      enum: ["donation", "claim", "consume", "refund", "admin"],
      required: true,
    },
    refType: {
      type: String,
      enum: ["donation", "job"],
      required: true,
    },
    refId: { type: String, required: true },
    operationId: { type: String, default: undefined },
    status: {
      type: String,
      enum: ["reserved", "applying", "applied", "failed"],
      default: "applied",
    },
    path: { type: String, default: undefined },
    amount: { type: Number, default: undefined },
    claimedAt: { type: Date, default: undefined },
    appliedAt: { type: Date, default: undefined },
    failedAt: { type: Date, default: undefined },
  },
  { timestamps: true },
);

creditLedgerSchema.index({ userId: 1, createdAt: -1 });
creditLedgerSchema.index({ operationId: 1 }, { unique: true, sparse: true });
creditLedgerSchema.index({ status: 1, claimedAt: 1 });

export const CreditLedgerModel: Model<ICreditLedger> =
  (mongoose.models.CreditLedger as Model<ICreditLedger>) ??
  mongoose.model<ICreditLedger>("CreditLedger", creditLedgerSchema);
