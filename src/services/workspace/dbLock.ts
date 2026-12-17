// Lock workspace lintas proses (API dan worker) di atas WorkspaceJobLock.
// `holderId` = id job, atau token sekali pakai untuk mutasi/close.
import type { Types } from "mongoose";
import { WorkspaceJobLockModel } from "../../models/WorkspaceJob.js";

export async function acquireWorkspaceLock(
  workspaceId: Types.ObjectId,
  holderId: Types.ObjectId,
  owner: string,
  leaseMs: number,
): Promise<boolean> {
  const now = new Date();
  try {
    await WorkspaceJobLockModel.findOneAndUpdate(
      { workspaceId, $or: [{ leaseUntil: { $lt: now } }, { jobId: null }] },
      {
        $set: {
          jobId: holderId,
          leaseOwner: owner,
          leaseUntil: new Date(now.getTime() + leaseMs),
        },
      },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
    );
    return true;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return false;
    throw err;
  }
}

export async function waitWorkspaceLock(
  workspaceId: Types.ObjectId,
  holderId: Types.ObjectId,
  owner: string,
  leaseMs: number,
  waitMs: number,
): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (await acquireWorkspaceLock(workspaceId, holderId, owner, leaseMs)) {
      return true;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function releaseWorkspaceLock(
  workspaceId: Types.ObjectId,
  holderId: Types.ObjectId,
  owner: string,
): Promise<void> {
  await WorkspaceJobLockModel.deleteOne({
    workspaceId,
    jobId: holderId,
    leaseOwner: owner,
  });
}
