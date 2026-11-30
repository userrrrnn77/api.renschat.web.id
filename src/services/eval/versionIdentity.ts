// backend/src/services/eval/versionIdentity.ts
import { createHash } from "node:crypto";
import { env } from "../../config/env.js";
import { SYSTEM_PROMPT_VERSION } from "../chat/systemPrompt.js";
import { RunVersionModel } from "../../models/RunVersion.js";

export const VERSION_IDENTITY_VERSION = "phase1-v1";
export const CONTEXT_BUILDER_VERSION = "context-builder-phase1-v1";
export const RETRIEVAL_VERSION = "retrieval-phase1-v1";
export const ROUTING_VERSION = "harness-phase3-v1";

export type Phase1Variant = "baseline" | "candidate";

export interface VersionStamp {
  identityVersion: string;
  runId: string;
  variant: Phase1Variant;
  promptVersion: string;
  promptHash: string;
  contextBuilderVersion: string;
  retrievalVersion: string;
  routingVersion: string;
  model: string;
  reasoning: string;
  maxTokens: number;
  harnessEnabled: boolean;
  datasetVersion: string;
  configHash: string;
  compatibility: "current" | "legacy_missing";
  createdAt: Date;
}

export interface VersionStampInput {
  runId: string;
  prompt: string;
  model: string;
  reasoning: string;
  maxTokens: number;
  variant?: Phase1Variant;
  promptVersion?: string;
  contextBuilderVersion?: string;
  retrievalVersion?: string;
  routingVersion?: string;
  harnessEnabled?: boolean;
  datasetVersion?: string;
  createdAt?: Date;
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map((item) => stableJson(item)).join(",") + "]";
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return (
    "{" +
    keys
      .map((key) => JSON.stringify(key) + ":" + stableJson(record[key]))
      .join(",") +
    "}"
  );
}

export function buildVersionStamp(input: VersionStampInput): VersionStamp {
  const promptHash = sha256(input.prompt);
  const fields = {
    identityVersion: VERSION_IDENTITY_VERSION,
    variant: input.variant ?? "baseline",
    promptVersion: input.promptVersion ?? SYSTEM_PROMPT_VERSION,
    promptHash,
    contextBuilderVersion:
      input.contextBuilderVersion ?? CONTEXT_BUILDER_VERSION,
    retrievalVersion: input.retrievalVersion ?? RETRIEVAL_VERSION,
    routingVersion: input.routingVersion ?? ROUTING_VERSION,
    model: input.model,
    reasoning: input.reasoning,
    maxTokens: input.maxTokens,
    harnessEnabled: input.harnessEnabled ?? env.HARNESS_ENABLED,
    datasetVersion: input.datasetVersion ?? "phase1-v1",
    compatibility: "current" as const,
  };
  const configHash = sha256(stableJson(fields));
  return Object.assign(
    {
      runId: input.runId,
      configHash,
      createdAt: input.createdAt ?? new Date(),
    },
    fields,
  ) as VersionStamp;
}

export function variantCacheKey(stamp: VersionStamp): string {
  return "phase1:" + stamp.variant + ":" + stamp.configHash;
}

export function compareVersionStamp(
  a: VersionStamp,
  b: VersionStamp,
): { same: boolean; differences: string[] } {
  const keys: Array<keyof VersionStamp> = [
    "identityVersion",
    "variant",
    "promptVersion",
    "promptHash",
    "contextBuilderVersion",
    "retrievalVersion",
    "routingVersion",
    "model",
    "reasoning",
    "maxTokens",
    "harnessEnabled",
    "datasetVersion",
    "configHash",
    "compatibility",
  ];
  const differences: string[] = [];
  for (const key of keys) {
    if (a[key] !== b[key]) differences.push(key);
  }
  return { same: differences.length === 0, differences };
}

export function selectPhase1Baseline() {
  return {
    variant: "baseline" as Phase1Variant,
    promptVersion: SYSTEM_PROMPT_VERSION,
    contextBuilderVersion: CONTEXT_BUILDER_VERSION,
    retrievalVersion: RETRIEVAL_VERSION,
    routingVersion: ROUTING_VERSION,
    model: env.MODEL_MAIN,
    reasoning: env.REASONING_DEFAULT,
    maxTokens: env.MAX_OUTPUT_TOKENS,
    harnessEnabled: env.HARNESS_ENABLED,
  };
}

export function legacyVersionStamp(runId: string): VersionStamp {
  return {
    identityVersion: VERSION_IDENTITY_VERSION,
    runId,
    variant: "baseline",
    promptVersion: "legacy-unknown",
    promptHash: "legacy-unknown",
    contextBuilderVersion: "legacy-unknown",
    retrievalVersion: "legacy-unknown",
    routingVersion: "legacy-unknown",
    model: "legacy-unknown",
    reasoning: "legacy-unknown",
    maxTokens: 0,
    harnessEnabled: false,
    datasetVersion: "legacy",
    configHash: "legacy",
    compatibility: "legacy_missing",
    createdAt: new Date(0),
  };
}

export async function recordRunVersion(stamp: VersionStamp): Promise<void> {
  try {
    await RunVersionModel.updateOne(
      { runId: stamp.runId },
      { $setOnInsert: stamp },
      { upsert: true },
    );
  } catch (error) {
    // Concurrent upserts on the unique runId index can raise a duplicate
    // key; the winning insert already recorded the same stamp.
    if ((error as { code?: number }).code === 11000) return;
    throw error;
  }
}
