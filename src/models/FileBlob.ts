import mongoose, { Schema, Types, type Model } from "mongoose";
import type { StorageDriver } from "./FileDoc.js";

export interface IFileBlobStorage {
  driver: StorageDriver;
  key: string;
  url?: string;
}

export interface IFileBlob {
  userId: Types.ObjectId;
  sha256: string;
  size: number;
  storage: IFileBlobStorage;
  refCount: number;
  createdAt: Date;
  updatedAt: Date;
}

const blobStorageSchema = new Schema<IFileBlobStorage>(
  {
    driver: {
      type: String,
      enum: ["r2", "local", "cloudinary"],
      default: "r2",
      required: true,
    },
    key: { type: String, required: true },
    url: String,
  },
  { _id: false },
);

const fileBlobSchema = new Schema<IFileBlob>(
  {
    userId: { type: Types.ObjectId, ref: "User", required: true },
    sha256: { type: String, required: true },
    size: { type: Number, required: true },
    storage: { type: blobStorageSchema, required: true },
    refCount: { type: Number, default: 0, required: true },
  },
  { timestamps: true },
);

fileBlobSchema.index({ userId: 1, sha256: 1, size: 1 }, { unique: true });

export const FileBlobModel: Model<IFileBlob> =
  (mongoose.models.FileBlob as Model<IFileBlob>) ??
  mongoose.model<IFileBlob>("FileBlob", fileBlobSchema);
