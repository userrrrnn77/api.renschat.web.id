// src/services/ingest/chunkReconcile.ts
//
// Phase 6B: idempotent chunk reconciliation.
//
// Goals:
//   - Stable chunk identity across re-ingest when text at a given idx is
//     unchanged. Preserves the existing ChunkVector, so semantic search
//     keeps working on unchanged chunks even when a later embed pass fails
//     for changed/new chunks.
//   - Cascade-invalidate ChunkVector for chunks whose text changed and for
//     chunks that no longer exist in the new extraction.
//   - Upsert by (fileId, idx). The unique index on (fileId, idx) makes
//     concurrent writers converge on a single document; the loser of the
//     insert race receives E11000 and treats it as success because both
//     writers derive from the same extraction of the same bytes.
//
// This function does NOT call the embedding provider; it returns the list
// of chunks that need (re-)embedding so the caller can decide whether to
// run inline or enqueue to a worker.

import type { Types } from "mongoose";
import { ChunkModel } from "../../models/Chunk.js";
import { ChunkVectorModel } from "../../models/ChunkVector.js";
import { env } from "../../config/env.js";

export interface ChunkReconcileInput {
  fileId: Types.ObjectId;
  sessionId?: Types.ObjectId;
  projectId?: Types.ObjectId | null;
  newTexts: string[];
}

export interface ChunkReconcileResult {
  inserted: number;
  updated: number;
  deleted: number;
  vectorsInvalidated: number;
  chunksNeedingEmbed: Array<{ _id: Types.ObjectId; text: string }>;
}

export async function reconcileChunks(
  input: ChunkReconcileInput,
): Promise<ChunkReconcileResult> {
  const { fileId, sessionId, projectId, newTexts } = input;
  const ownership = projectId
    ? { projectId, sessionId: null }
    : { sessionId: sessionId ?? null, projectId: null };

  const existing = await ChunkModel.find({ fileId })
    .select({ _id: 1, idx: 1, text: 1 })
    .lean();
  const existingByIdx = new Map(existing.map((c) => [c.idx, c]));

  const toUpsert: Array<{ idx: number; text: string }> = [];
  const toDelete: Types.ObjectId[] = [];
  const toInvalidateVectors: Types.ObjectId[] = [];

  for (let i = 0; i < newTexts.length; i += 1) {
    const ex = existingByIdx.get(i);
    const text = newTexts[i] as string;
    if (!ex) {
      toUpsert.push({ idx: i, text });
    } else if (ex.text !== text) {
      toUpsert.push({ idx: i, text });
      toInvalidateVectors.push(ex._id);
    }
    // unchanged → leave chunk + its ChunkVector untouched.
  }
  for (const ex of existing) {
    if (ex.idx >= newTexts.length) toDelete.push(ex._id);
  }

  let deleted = 0;
  let vectorsInvalidated = 0;

  if (toDelete.length > 0) {
    await ChunkVectorModel.deleteMany({ chunkId: { $in: toDelete } });
    const r = await ChunkModel.deleteMany({ _id: { $in: toDelete } });
    deleted = r.deletedCount ?? 0;
  }

  if (toInvalidateVectors.length > 0) {
    const v = await ChunkVectorModel.deleteMany({
      chunkId: { $in: toInvalidateVectors },
    });
    vectorsInvalidated = v.deletedCount ?? 0;
    await ChunkModel.updateMany(
      { _id: { $in: toInvalidateVectors } },
      {
        $set: {
          embedding: null,
          embeddingModel: null,
          embeddedAt: null,
        },
      },
    );
  }

  let inserted = 0;
  let updated = 0;
  if (toUpsert.length > 0) {
    const ops = toUpsert.map((u) => ({
      updateOne: {
        filter: { fileId, idx: u.idx },
        update: {
          $set: {
            text: u.text,
            ...ownership,
            embedding: null,
            embeddingModel: null,
            embeddedAt: null,
          },
        },
        upsert: true,
      },
    }));
    try {
      const result = await ChunkModel.bulkWrite(ops, { ordered: false });
      inserted = result.upsertedCount ?? 0;
      updated = result.modifiedCount ?? 0;
    } catch (err) {
      const code = (err as { code?: number } | null)?.code;
      // 11000 = duplicate key on a concurrent insert. Both writers derive
      // from the same extraction, so text is consistent; treat as success.
      if (code !== 11000) throw err;
    }
  }

  // Which chunks still lack an embedding for the current model? Includes
  // chunks we just upserted, plus legacy rows whose embeddingModel
  // predates the current model or is missing entirely.
  const chunksNeedingEmbed = await ChunkModel.find({
    fileId,
    $or: [
      { embedding: { $exists: false } },
      { embeddingModel: { $ne: env.EMBEDDING_MODEL } },
      { embeddedAt: { $exists: false } },
      { embeddedAt: null },
    ],
  })
    .select({ _id: 1, text: 1 })
    .lean();

  return {
    inserted,
    updated,
    deleted,
    vectorsInvalidated,
    chunksNeedingEmbed: chunksNeedingEmbed.map((c) => ({
      _id: c._id,
      text: c.text,
    })),
  };
}
