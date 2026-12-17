// src/services/workspace/jobReconcile.ts
//
// Phase 5 — authorized reconciliation entry point for a workspace_check
// step that was still pending when the SSE turn ended. Callable by the
// FE (with the normal user auth) for the originating session/turn. It
// never mutates the job; it reads the job through `getWorkspaceJobForUser`
// so cross-user access is rejected by the existing ownership check.
import { Types } from "mongoose";
import { getWorkspaceJobForUser } from "./jobs.js";
import { sanitizeActivityOutput } from "../chat/activitySanitize.js";

export interface JobReconcileResult {
  jobId: string;
  sessionId: string;
  turnId: string | null;
  profile: "test" | "typecheck";
  status:
    | "queued"
    | "running"
    | "cancelling"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "expired";
  exitCode: number | null;
  ok: boolean | null;
  output: string;
  truncated: boolean;
  finishedAt: string | null;
}

export async function reconcileWorkspaceJobForTurn(input: {
  userId: Types.ObjectId;
  jobId: Types.ObjectId;
}): Promise<JobReconcileResult> {
  const job = await getWorkspaceJobForUser(input.jobId, input.userId);
  const combined = [job.stdout ?? "", job.stderr ?? ""]
    .filter(Boolean)
    .join("\n");
  return {
    jobId: String(job._id),
    sessionId: String(job.sessionId),
    turnId: job.turnId ?? null,
    profile: job.profile as "test" | "typecheck",
    status: job.status,
    exitCode: job.exitCode ?? null,
    ok: job.ok ?? null,
    output: sanitizeActivityOutput(combined, 2048),
    truncated: job.truncated,
    finishedAt: job.finishedAt ? job.finishedAt.toISOString() : null,
  };
}
