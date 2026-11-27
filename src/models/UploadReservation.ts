import mongoose, { Schema, Types, type Model } from "mongoose";

export type UploadReservationStatus = "active" | "committed" | "released";

export interface IUploadReservation {
  fileId: Types.ObjectId;
  userId: Types.ObjectId;
  bytes: number;
  status: UploadReservationStatus;
  expiresAt: Date;
  committedAt?: Date;
  releasedAt?: Date;
  reason?: string;
  /** Set after commitReservation moves bytes from reserved → used. */
  quotaAppliedAt?: Date;
  /** Set while a caller is applying the commit quota delta (claim). */
  quotaApplyingAt?: Date;
  /** Set after releaseReservation reverses the reservation's quota effect. */
  quotaReleasedAt?: Date;
  /** Set while a caller is applying the release quota delta (claim). */
  quotaReleasingAt?: Date;
  /** "active" → release reserved; "committed" → release used. */
  quotaReleasedFrom?: "active" | "committed";
  createdAt: Date;
  updatedAt: Date;
}

const uploadReservationSchema = new Schema<IUploadReservation>(
  {
    fileId: { type: Types.ObjectId, ref: "FileDoc", required: true },
    userId: { type: Types.ObjectId, ref: "User", required: true },
    bytes: { type: Number, required: true },
    status: {
      type: String,
      enum: ["active", "committed", "released"],
      default: "active",
      required: true,
    },
    expiresAt: { type: Date, required: true },
    committedAt: { type: Date, default: undefined },
    releasedAt: { type: Date, default: undefined },
    reason: { type: String, default: undefined },
    quotaAppliedAt: { type: Date, default: undefined },
    quotaApplyingAt: { type: Date, default: undefined },
    quotaReleasedAt: { type: Date, default: undefined },
    quotaReleasingAt: { type: Date, default: undefined },
    quotaReleasedFrom: {
      type: String,
      enum: ["active", "committed"],
      default: undefined,
    },
  },
  { timestamps: true },
);

uploadReservationSchema.index({ fileId: 1 }, { unique: true });
uploadReservationSchema.index({ userId: 1, status: 1 });
uploadReservationSchema.index({ status: 1, expiresAt: 1 });

export const UploadReservationModel: Model<IUploadReservation> =
  (mongoose.models.UploadReservation as Model<IUploadReservation>) ??
  mongoose.model<IUploadReservation>(
    "UploadReservation",
    uploadReservationSchema,
  );
