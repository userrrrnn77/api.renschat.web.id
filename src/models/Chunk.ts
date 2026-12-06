// src/models/Chunk.ts

import mongoose, { Schema, Types, type Model } from "mongoose";

export interface IChunk {
  fileId: Types.ObjectId;
  /** Sesi untuk chunk sesi. Null/undefined untuk chunk proyek. */
  sessionId?: Types.ObjectId;
  /** Proyek untuk chunk proyek. Null/undefined untuk chunk sesi. */
  projectId?: Types.ObjectId;
  idx: number;
  text: string;
  /** Vector embedding (float32 diserialisasi sebagai number[]). */
  embedding?: number[];
  /** Nama model yang menghasilkan embedding ini (audit / re-embed). */
  embeddingModel?: string;
  /** Timestamp saat embedding berhasil disimpan. Null/undefined = belum. */
  embeddedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const chunkSchema = new Schema<IChunk>(
  {
    fileId: { type: Types.ObjectId, ref: "FileDoc", required: true },
    sessionId: { type: Types.ObjectId, ref: "Session", required: false },
    projectId: { type: Types.ObjectId, ref: "Project", default: null },
    idx: { type: Number, required: true },
    text: { type: String, required: true },
    embedding: { type: [Number], default: undefined },
    embeddingModel: String,
    embeddedAt: Date,
  },
  { timestamps: true },
);

chunkSchema.pre("validate", function () {
  const hasSession = this.sessionId != null;
  const hasProject = this.projectId != null;

  if (hasSession === hasProject) {
    throw new Error("Chunk requires exactly one of sessionId or projectId");
  }
});

// Phase 6B: unique to make reconcileChunks upsert safe against concurrent
// inserts (two workers that both pass the lease check because the first
// worker's lease expired mid-ingest). Before enabling on a live DB run
// `bun run scripts/migrate-chunk-idx-unique.ts` to remove existing
// duplicates; a fresh DB gets the index on first Model.init().
chunkSchema.index({ fileId: 1, idx: 1 }, { unique: true });
chunkSchema.index({ projectId: 1, fileId: 1 });
chunkSchema.index(
  { text: "text" },
  { default_language: "none", name: "chunk_text" },
);
// Index untuk backfill / audit: query { embeddedAt: { $exists: false } }.
chunkSchema.index({ embeddedAt: 1 }, { sparse: true });
// Phase 5 — identifier search `find({sessionId, text: /regex/})` tidak
// bisa memakai text index (regex bukan $text) dan tanpa index ini akan
// full scan seluruh collection. Index ini juga mempercepat `$text`
// (Mongo pakai index text dulu, lalu filter sessionId post-hoc — tapi
// dengan index sessionId, filtering lebih murah pada sesi kecil).
chunkSchema.index({ sessionId: 1 });

export const ChunkModel: Model<IChunk> =
  (mongoose.models.Chunk as Model<IChunk>) ??
  mongoose.model<IChunk>("Chunk", chunkSchema);
