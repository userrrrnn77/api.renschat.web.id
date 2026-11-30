// backend/src/services/eval/turnVersion.ts
import { currentTrace } from "../metrics/trace.js";
import { RunVersionModel } from "../../models/RunVersion.js";
import {
  buildVersionStamp,
  legacyVersionStamp,
  recordRunVersion,
  type Phase1Variant,
  type VersionStamp,
} from "./versionIdentity.js";

export interface StampTurnVersionInput {
  prompt: string;
  model: string;
  reasoning: string;
  maxTokens: number;
  runId?: string;
  variant?: Phase1Variant;
  datasetVersion?: string;
  harnessEnabled?: boolean;
}

function resolveRunId(explicit?: string): string | null {
  if (explicit) return explicit;
  const trace = currentTrace();
  return trace?.runId ?? null;
}

export async function stampTurnVersion(
  input: StampTurnVersionInput,
): Promise<VersionStamp | null> {
  const runId = resolveRunId(input.runId);
  if (!runId) return null;
  const stamp = buildVersionStamp({
    runId,
    prompt: input.prompt,
    model: input.model,
    reasoning: input.reasoning,
    maxTokens: input.maxTokens,
    variant: input.variant,
    datasetVersion: input.datasetVersion,
    harnessEnabled: input.harnessEnabled,
  });
  await recordRunVersion(stamp);
  return stamp;
}

export async function lookupRunVersion(runId: string): Promise<VersionStamp> {
  const doc = await RunVersionModel.findOne({ runId }).lean();
  if (doc) return doc as unknown as VersionStamp;
  return legacyVersionStamp(runId);
}

export async function getOrStampTurnVersion(
  input: StampTurnVersionInput,
): Promise<VersionStamp | null> {
  const runId = resolveRunId(input.runId);
  if (!runId) return null;
  const existing = await RunVersionModel.findOne({ runId }).lean();
  if (existing) return existing as unknown as VersionStamp;
  const stamp = buildVersionStamp({
    runId,
    prompt: input.prompt,
    model: input.model,
    reasoning: input.reasoning,
    maxTokens: input.maxTokens,
    variant: input.variant,
    datasetVersion: input.datasetVersion,
    harnessEnabled: input.harnessEnabled,
  });
  await recordRunVersion(stamp);
  return stamp;
}
