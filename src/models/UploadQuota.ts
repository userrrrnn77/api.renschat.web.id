import mongoose, { Schema, Types, type Model } from "mongoose";

export interface IUploadQuota {
  userId: Types.ObjectId;
  limitBytes: number;
  usedBytes: number;
  reservedBytes: number;
  createdAt: Date;
  updatedAt: Date;
}

const uploadQuotaSchema = new Schema<IUploadQuota>(
  {
    userId: { type: Types.ObjectId, ref: "User", required: true },
    limitBytes: { type: Number, required: true },
    usedBytes: { type: Number, default: 0, required: true },
    reservedBytes: { type: Number, default: 0, required: true },
  },
  { timestamps: true },
);

uploadQuotaSchema.index({ userId: 1 }, { unique: true });

export const UploadQuotaModel: Model<IUploadQuota> =
  (mongoose.models.UploadQuota as Model<IUploadQuota>) ??
  mongoose.model<IUploadQuota>("UploadQuota", uploadQuotaSchema);
