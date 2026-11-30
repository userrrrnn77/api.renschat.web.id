// src/services/worker/lease.ts
import { randomUUID } from "node:crypto";
import type { HydratedDocument } from "mongoose";
import { env } from "../../config/env.js";
import { FileDocModel, type IFileDoc } from "../../models/FileDoc.js";

export const WORKER_ID: string = env.WORKER_ID ?? `worker-${randomUUID()}`;

export interface LeaseFields {
  ownerField: "ingestLeaseOwner" | "embedLeaseOwner";
  untilField: "ingestLeaseUntil" | "embedLeaseUntil";
  heartbeatField: "ingestHeartbeatAt" | "embedHeartbeatAt";
  attemptsField: "ingestAttempts" | "embedAttempts";
}

export const INGEST_LEASE: LeaseFields = {
  ownerField: "ingestLeaseOwner",
  untilField: "ingestLeaseUntil",
  heartbeatField: "ingestHeartbeatAt",
  attemptsField: "ingestAttempts",
};

export const EMBED_LEASE: LeaseFields = {
  ownerField: "embedLeaseOwner",
  untilField: "embedLeaseUntil",
  heartbeatField: "embedHeartbeatAt",
  attemptsField: "embedAttempts",
};

export interface ClaimedFile {
  doc: HydratedDocument<IFileDoc>;
  heartbeat: () => Promise<boolean>;
  release: () => Promise<void>;
}

export async function claimNextFile(
  lease: LeaseFields,
  filter: Record<string, unknown>,
): Promise<ClaimedFile | null> {
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + env.WORKER_LEASE_MS);

  const claimed = (await FileDocModel.findOneAndUpdate(
    {
      ...filter,
      $and: [
        {
          $or: [
            { [lease.untilField]: { $exists: false } },
            { [lease.untilField]: null },
            { [lease.untilField]: { $lt: now } },
          ],
        },
        {
          $or: [
            { nextAttemptAt: null },
            { nextAttemptAt: { $lte: now } },
          ],
        },
      ],
    },
    {
      $set: {
        [lease.ownerField]: WORKER_ID,
        [lease.untilField]: leaseUntil,
        [lease.heartbeatField]: now,
      },
      $inc: { [lease.attemptsField]: 1 },
    },
    { sort: { createdAt: 1 }, new: true },
  )) as HydratedDocument<IFileDoc> | null;

  if (!claimed) return null;
  const id = claimed._id;

  const heartbeat = async (): Promise<boolean> => {
    const t = new Date();
    const res = await FileDocModel.updateOne(
      { _id: id, [lease.ownerField]: WORKER_ID },
      {
        $set: {
          [lease.untilField]: new Date(t.getTime() + env.WORKER_LEASE_MS),
          [lease.heartbeatField]: t,
        },
      },
    );
    return (res.modifiedCount ?? 0) > 0;
  };

  const release = async (): Promise<void> => {
    await FileDocModel.updateOne(
      { _id: id, [lease.ownerField]: WORKER_ID },
      { $set: { [lease.ownerField]: null, [lease.untilField]: null } },
    );
  };

  return { doc: claimed, heartbeat, release };
}
