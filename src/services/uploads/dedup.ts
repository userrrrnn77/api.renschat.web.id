import { createHash } from "node:crypto";
import { Types } from "mongoose";
import { FileBlobModel } from "../../models/FileBlob.js";
import type { IFileDocStorage } from "../../models/FileDoc.js";
import { getStorage } from "../../storage/index.js";
import { logger } from "../../config/logger.js";

export interface ObjectDigest {
  size: number;
  sha256: string;
  sample: Uint8Array;
  exceededMax: boolean;
}

export async function digestObjectStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  sampleLimit: number,
): Promise<ObjectDigest> {
  const reader = stream.getReader();
  const hash = createHash("sha256");
  let size = 0;
  let exceededMax = false;
  let sample = Buffer.alloc(0);

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const chunk = Buffer.from(value);
      size += chunk.byteLength;

      if (size > maxBytes) {
        exceededMax = true;
        await reader.cancel();
        break;
      }

      hash.update(chunk);

      if (sample.byteLength < sampleLimit) {
        const need = sampleLimit - sample.byteLength;
        sample = Buffer.concat([sample, chunk.subarray(0, need)]);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  return {
    size,
    sha256: hash.digest("hex"),
    sample,
    exceededMax,
  };
}

export async function acquireFileBlob(params: {
  userId: Types.ObjectId;
  sha256: string;
  size: number;
  storage: IFileDocStorage;
  newKey: string;
}): Promise<{
  blobId: Types.ObjectId;
  key: string;
  deduped: boolean;
}> {
  const { userId, sha256, size, storage, newKey } = params;

  const blob = await FileBlobModel.findOneAndUpdate(
    { userId, sha256, size },
    {
      $inc: { refCount: 1 },
      $setOnInsert: {
        userId,
        sha256,
        size,
        storage: {
          driver: storage.driver,
          key: newKey,
        },
      },
    },
    {
      upsert: true,
      new: true,
      setDefaultsOnInsert: true,
    },
  ).lean();

  if (!blob) {
    throw new Error("File blob acquisition failed");
  }

  const deduped = blob.storage.key !== newKey;

  if (deduped) {
    const store = getStorage();
    try {
      // FileDocs in other sessions may still point to this exact key.
      if ((await store.head(blob.storage.key)) === null) {
        const bytes = await store.readBytes(newKey, size + 1);
        if (bytes.length !== size || createHash("sha256").update(bytes).digest("hex") !== sha256) {
          throw new Error("Duplicate upload changed before blob recovery");
        }
        const source = await store.head(newKey);
        if (!source) throw new Error("Duplicate upload missing during blob recovery");
        await store.writeAt(blob.storage.key, bytes, source.contentType ?? "application/octet-stream");
      }
    } catch (err) {
      // The caller never received this reference.
      await releaseFileBlob(blob._id, store);
      throw err;
    }

    await store.delete(newKey)
      .catch((err: unknown) => {
        logger.warn(
          { err, key: newKey, blobId: String(blob?._id) },
          "delete duplicate upload object failed",
        );
      });
  }

  return {
    blobId: blob._id,
    key: blob.storage.key,
    deduped,
  };
}

export async function releaseFileBlob(
  blobId: Types.ObjectId,
  storage = getStorage(),
): Promise<void> {
  const blob = await FileBlobModel.findOneAndUpdate(
    { _id: blobId },
    { $inc: { refCount: -1 } },
    { new: true },
  ).lean();

  if (!blob) return;
  if (blob.refCount > 0) return;

  const deleted = await FileBlobModel.deleteOne({
    _id: blobId,
    refCount: { $lte: 0 },
  });

  if ((deleted.deletedCount ?? 0) === 0) return;

  await storage.delete(blob.storage.key).catch((err: unknown) => {
    logger.warn(
      { err, key: blob.storage.key, blobId: String(blobId) },
      "delete unreferenced blob failed",
    );
  });
}
