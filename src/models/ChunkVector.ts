import mongoose, { Schema, Types, type Model } from "mongoose";

export interface IChunkVector {
  chunkId: Types.ObjectId;
  fileId: Types.ObjectId;
  sessionId: Types.ObjectId;
  idx: number;
  embedding: number[];
  embeddingModel: string;
  dimension: number;
  embeddedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const chunkVectorSchema = new Schema<IChunkVector>(
  {
    chunkId: {
      type: Schema.Types.ObjectId,
      ref: "Chunk",
      required: true,
      unique: true,
    },
    fileId: { type: Schema.Types.ObjectId, ref: "FileDoc", required: true },
    sessionId: { type: Schema.Types.ObjectId, ref: "Session", required: true },
    idx: { type: Number, required: true },
    embedding: { type: [Number], required: true },
    embeddingModel: { type: String, required: true },
    dimension: { type: Number, required: true },
    embeddedAt: { type: Date, required: true },
  },
  { timestamps: true },
);

chunkVectorSchema.index({ chunkId: 1 }, { unique: true });
chunkVectorSchema.index({
  sessionId: 1,
  embeddingModel: 1,
  dimension: 1,
});
chunkVectorSchema.index({
  fileId: 1,
  embeddingModel: 1,
  dimension: 1,
});
chunkVectorSchema.index({ embeddedAt: 1 });

export const ChunkVectorModel: Model<IChunkVector> =
  (mongoose.models.ChunkVector as Model<IChunkVector>) ??
  mongoose.model<IChunkVector>("ChunkVector", chunkVectorSchema);
