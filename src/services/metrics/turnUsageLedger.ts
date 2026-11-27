// src/services/metrics/turnUsageLedger.ts
import type { Types } from "mongoose";
import { TurnUsageModel, type ITurnUsage } from "../../models/TurnUsage.js";
import type { usageSummary } from "../llm/turnUsage.js";

type Summary = ReturnType<typeof usageSummary>;

export interface TurnUsageInput {
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  runId: Types.ObjectId;
  status: "done" | "aborted" | "error";
  cached: boolean;
  errorCode?: string | undefined;
  at?: Date | undefined;
  /**
   * Phase 5: estimasi token turn (prompt + output) dari sisi coordinator
   * (`buildContext().tokenEstimate` + estimasi output). Hanya terisi bila
   * caller menyediakannya; `null` bila tidak. Nilai `reportedTokens` tetap
   * menjadi sumber kebenaran saat usage provider lengkap; `estimatedTokens`
   * dipakai saat usage hilang/partial.
   */
  estimatedTokens?: number | null | undefined;
}

export function buildTurnUsageDoc(
  input: TurnUsageInput,
  summary: Summary,
): ITurnUsage {
  const allUnreported =
    summary.modelCalls > 0 && summary.unreportedCalls === summary.modelCalls;
  return {
    userId: input.userId,
    sessionId: input.sessionId,
    runId: input.runId,
    at: input.at ?? new Date(),
    status: input.status,
    cached: input.cached,
    ...(input.errorCode ? { errorCode: input.errorCode } : {}),
    modelCalls: summary.modelCalls,
    unreportedCalls: summary.unreportedCalls,
    // `reportedTokens` hanya boleh dinyatakan lengkap bila SEMUA call
    // melaporkan usage. Partial tetap disimpan sebagai angka parsial
    // bersama `estimatedTokens` agar konsumen bisa membedakan.
    reportedTokens: allUnreported ? null : summary.reportedTokens,
    // Schema `TurnUsage.estimatedTokens` dideklarasikan `number` (Mongoose
    // `InferSchemaType`), tetapi Mongoose `Number` menerima `null` pada
    // runtime. `null` di sini sinyal eksplisit "tidak ada estimasi"
    // (berbeda dari 0 yang berarti "estimasi = 0 token"), sehingga
    // cast di bawah mempertahankan semantik tanpa memecah tipe model.
    // Konsumen wajib memperlakukan `null` sebagai ketiadaan data.
    estimatedTokens: (input.estimatedTokens ?? null) as number,
    estimatedUsd: summary.estimatedUsd,
    unpricedCalls: summary.unpricedCalls,
    models: summary.models.slice(0, 8),
  };
}

export async function saveTurnUsage(
  input: TurnUsageInput,
  summary: Summary,
): Promise<void> {
  const doc = buildTurnUsageDoc(input, summary);
  await TurnUsageModel.updateOne(
    { runId: doc.runId },
    { $setOnInsert: doc },
    { upsert: true },
  );
}
