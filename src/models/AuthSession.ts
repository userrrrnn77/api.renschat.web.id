import mongoose, { Schema, Types, type Model } from "mongoose";

export interface IAuthSession {
  userId: Types.ObjectId;
  deviceLabel?: string;
  userAgent?: string;
  currentRefreshHash: string;
  previousRefreshHash?: string;
  previousValidUntil?: Date;
  accessVersion: number;
  lastUsedAt: Date;
  refreshExpiresAt: Date;
  revokedAt?: Date;
  revokedReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const authSessionSchema = new Schema<IAuthSession>(
  {
    userId: { type: Types.ObjectId, ref: "User", required: true },
    deviceLabel: { type: String, default: undefined },
    userAgent: { type: String, default: undefined },
    currentRefreshHash: { type: String, required: true },
    previousRefreshHash: { type: String, default: undefined },
    previousValidUntil: { type: Date, default: undefined },
    accessVersion: { type: Number, required: true, default: 1 },
    lastUsedAt: { type: Date, required: true },
    refreshExpiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: undefined },
    revokedReason: { type: String, default: undefined },
  },
  { timestamps: true },
);

authSessionSchema.index({ userId: 1, revokedAt: 1 });
authSessionSchema.index({ currentRefreshHash: 1 });
authSessionSchema.index({ previousRefreshHash: 1 });
authSessionSchema.index({ refreshExpiresAt: 1 }, { expireAfterSeconds: 0 });

export const AuthSessionModel: Model<IAuthSession> =
  (mongoose.models.AuthSession as Model<IAuthSession>) ??
  mongoose.model<IAuthSession>("AuthSession", authSessionSchema);
