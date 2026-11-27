// src/services/generation/executor.ts
// Phase 12: generation worker entrypoint.
//
// NEED src/services/generation/pipeline.ts
// NEED src/services/media/flux2.ts
// NEED src/services/media/flux3.ts
// NEED src/services/media/cosmos.ts
// NEED src/services/media/python.ts
// NEED src/services/media/storage.ts
//
// Kontrak yang dibutuhkan dari pipeline saat ini:
//   runGenerationPipeline(job, onHeartbeat)
//     → { ok: true; fileId?: Types.ObjectId }
//     | { ok: false; error: { code: string; message: string } }
//
// Fungsi di bawah ini hanya dispatcher tipis; tidak meng-klaim hasil
// sampai pipeline source dikirim dan di-wire di sini. Tanpa wiring,
// job akan ditandai failed/retry oleh generationWorker → status jujur,
// tidak ada debit ganda karena refund path tetap idempoten.

import type { HydratedDocument } from "mongoose";
import type { IGenerationJob } from "../../models/GenerationJob.js";

export interface GenerationExecutorOk {
  ok: true;
  fileId?: import("mongoose").Types.ObjectId;
}
export interface GenerationExecutorErr {
  ok: false;
  error: { code: string; message: string };
}
export type GenerationExecutorResult =
  | GenerationExecutorOk
  | GenerationExecutorErr;

export async function executeGenerationJob(
  job: HydratedDocument<IGenerationJob>,
  onHeartbeat: () => Promise<void>,
): Promise<GenerationExecutorResult> {
  await onHeartbeat();
  return {
    ok: false,
    error: {
      code: "EXECUTOR_NOT_WIRED",
      message: `generation executor untuk engine=${job.engine} belum di-wire; NEED pipeline source`,
    },
  };
}
