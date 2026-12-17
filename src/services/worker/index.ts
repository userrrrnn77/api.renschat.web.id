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
import {
  startWorkspaceJobWorker,
  stopWorkspaceJobWorker,
} from "../workspace/jobs.js";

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
  startWorkspaceJobWorker();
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
    stopWorkspaceJobWorker(),
  ]);
  stopJobRecoveryScheduler();
  logger.info("worker: stopped");
}
