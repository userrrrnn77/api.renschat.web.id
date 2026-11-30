// src/services/worker/cancel.ts
import { Types } from "mongoose";
import { GenerationJobModel } from "../../models/GenerationJob.js";
import { SummaryJobModel } from "../../models/SummaryJob.js";
import { FileDocModel } from "../../models/FileDoc.js";

export type CancelTarget = "generation" | "summary" | "file";

export async function requestCancel(
  target: CancelTarget,
  id: Types.ObjectId | string,
): Promise<{ ok: boolean; reason?: string }> {
  const now = new Date();
  if (target === "generation") {
    const res = await GenerationJobModel.updateOne(
      { _id: id, status: { $in: ["queued", "running"] } },
      { $set: { cancelRequestedAt: now } },
    );
    return res.modifiedCount
      ? { ok: true }
      : { ok: false, reason: "not_cancellable" };
  }
  if (target === "summary") {
    const res = await SummaryJobModel.updateOne(
      { _id: id, status: { $in: ["queued", "running"] } },
      { $set: { cancelRequestedAt: now } },
    );
    return res.modifiedCount
      ? { ok: true }
      : { ok: false, reason: "not_cancellable" };
  }
  const res = await FileDocModel.updateOne(
    {
      _id: id,
      $or: [
        { status: "processing" },
        { status: "ready", indexStatus: { $in: ["pending", "indexing"] } },
      ],
    },
    { $set: { cancelRequestedAt: now } },
  );
  return res.modifiedCount
    ? { ok: true }
    : { ok: false, reason: "not_cancellable" };
}
