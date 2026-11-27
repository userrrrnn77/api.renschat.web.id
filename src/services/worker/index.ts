// src/services/worker/index.ts
import { logger } from "../../config/logger.js";
import {
  recoverStaleJobs,
  startJobRecoveryScheduler,
  stopJobRecoveryScheduler,
} from "../generation/job.runner.js";
import { startIngestWorker, stopIngestWorker } from "./ingestWorker.js";
import { startEmbedWorker, stopEmbedWorker } from "./embedWorker.js";
import {
  startGenerationWorker,
  stopGenerationWorker,
} from "./generationWorker.js";
import { startSummaryWorker, stopSummaryWorker } from "./summaryWorker.js";

export async function startWorker(): Promise<void> {
  try {
    await recoverStaleJobs();
  } catch (err) {
    logger.warn({ err }, "worker: recoverStaleJobs failed");
  }
  startIngestWorker();
  startEmbedWorker();
  startGenerationWorker();
  startSummaryWorker();
  startJobRecoveryScheduler();
  logger.info("worker: all loops started");
}

export async function stopWorker(): Promise<void> {
  logger.info("worker: stopping");
  await Promise.all([
    stopIngestWorker(),
    stopEmbedWorker(),
    stopGenerationWorker(),
    stopSummaryWorker(),
  ]);
  stopJobRecoveryScheduler();
  logger.info("worker: stopped");
}
