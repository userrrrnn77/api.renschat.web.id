import { Types } from "mongoose";
import { FileDocModel, type IFileDoc } from "../../models/FileDoc.js";
import { ChunkModel } from "../../models/Chunk.js";
import { getStorage } from "../../storage/index.js";
import { logger } from "../../config/logger.js";
import { releaseReservation } from "./quota.js";
import { releaseFileBlob } from "./dedup.js";

type FileDocLean = IFileDoc & { _id: Types.ObjectId };

export interface FileDocDeleteFilter {
  _id: Types.ObjectId;
  userId?: Types.ObjectId;
}

export async function deleteFileDoc(
  filter: FileDocDeleteFilter,
): Promise<IFileDoc | null> {
  const doc = (await FileDocModel.findOneAndDelete(filter).lean()) as
    | FileDocLean
    | null;

  if (!doc) return null;

  await ChunkModel.deleteMany({ fileId: doc._id });
  await releaseReservation(doc._id, "file_deleted");

  if (doc.blobId) {
    await releaseFileBlob(doc.blobId);
    return doc;
  }

  try {
    await getStorage().delete(doc.storage.key);
  } catch (err) {
    logger.warn(
      { err, key: doc.storage.key, fileId: String(doc._id) },
      "storage delete failed after file doc removal",
    );
  }

  return doc;
}

export async function deleteFileDocById(
  id: Types.ObjectId,
): Promise<IFileDoc | null> {
  return deleteFileDoc({ _id: id });
}