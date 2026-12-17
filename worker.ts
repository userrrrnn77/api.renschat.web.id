// worker.ts
import mongoose from "mongoose";
import { env } from "./src/config/env.js";
import { logger } from "./src/config/logger.js";
import { connectToDatabase } from "./src/db/connect.js";
import { closePdfEngine } from "./src/services/pdf/engine.js";
import { startWorker, stopWorker } from "./src/services/worker/index.js";
import {
  startBrowserUseWorkerLoop,
  stopBrowserUseWorkerLoop,
} from "./src/services/research/browserUseWorker.js";
import {
  startSkyvernWorkerLoop,
  stopSkyvernWorkerLoop,
} from "./src/services/research/skyvernWorker.js";
import { registerProjectVerifier } from "./src/services/workspace/saveToProject.js";
import { ProjectModel } from "./src/models/Project.js";

async function bootstrap(): Promise<void> {
  if (!env.WORKER_ENABLED) {
    logger.fatal(
      "WORKER_ENABLED=false. Set WORKER_ENABLED=true in .env to run the worker.",
    );
    process.exit(1);
  }

  await connectToDatabase();
  registerProjectVerifier(async (userId, projectId) =>
    Boolean(await ProjectModel.exists({ _id: projectId, userId })),
  );
  await startWorker();
  startBrowserUseWorkerLoop();
  startSkyvernWorkerLoop();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "worker shutdown initiated");

    const forceTimer = setTimeout(() => {
      logger.fatal("worker forced exit after 30s");
      process.exit(1);
    }, 30_000);
    forceTimer.unref?.();

    try {
      await stopSkyvernWorkerLoop();
    } catch (err) {
      logger.error({ err }, "stopSkyvernWorkerLoop failed");
    }

    try {
      await stopBrowserUseWorkerLoop();
    } catch (err) {
      logger.error({ err }, "stopBrowserUseWorkerLoop failed");
    }

    try {
      await stopWorker();
    } catch (err) {
      logger.error({ err }, "stopWorker failed");
    }

    try {
      await closePdfEngine();
    } catch (err) {
      logger.error({ err }, "closePdfEngine error");
    }

    try {
      await mongoose.disconnect();
    } catch (err) {
      logger.error({ err }, "mongo disconnect error");
    }

    clearTimeout(forceTimer);
    logger.info("worker shutdown complete");
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

bootstrap().catch((err: unknown) => {
  logger.fatal({ err }, "worker bootstrap failed");
  process.exit(1);
});
