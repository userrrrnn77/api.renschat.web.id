// backend/src/models/RuntimeFlag.ts
//
// Phase 7 — sakelar runtime yang dibaca API dan worker tanpa redeploy.
// Perilaku: job baru membaca flag di awal turn; job yang sedang
// berjalan tidak re-read (kontrak jelas). Cache 30 s di accessor.
import mongoose, { Schema, type Model } from "mongoose";

export interface IRuntimeFlag {
  key: string;
  value: unknown;
  updatedAt: Date;
  updatedBy: string;
}

const schema = new Schema<IRuntimeFlag>({
  key: { type: String, required: true, unique: true, index: true },
  value: { type: Schema.Types.Mixed, required: true },
  updatedAt: { type: Date, required: true },
  updatedBy: { type: String, required: true },
});

export const RuntimeFlagModel: Model<IRuntimeFlag> =
  (mongoose.models.RuntimeFlag as Model<IRuntimeFlag>) ??
  mongoose.model<IRuntimeFlag>("RuntimeFlag", schema);
