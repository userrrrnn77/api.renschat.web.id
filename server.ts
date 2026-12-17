// src/server.ts

import mongoose from "mongoose";
import { env } from "./src/config/env.js";
import { logger } from "./src/config/logger.js";
import { connectToDatabase } from "./src/db/connect.js";
import { buildApp } from "./src/app.js";
import { closePdfEngine } from "./src/services/pdf/engine.js";
import { startCleanup, stopCleanup } from "./src/services/jobs/cleanup.js";
import {
  abortAllStreams,
  activeStreamCount,
} from "./src/services/chat/activeStreams.js";
import {
  drainIngestion,
  resumePendingEmbeddings,
  resumePendingIngestion,
} from "./src/services/ingest/index.js";
import {
  recoverStaleJobs,
  startJobRecoveryScheduler,
  stopJobRecoveryScheduler,
} from "./src/services/generation/job.runner.js";
import {
  registerStopWorkHook,
  startWorkspaceReaper,
} from "./src/services/workspace/lifecycle.js";
import { registerProjectVerifier } from "./src/services/workspace/saveToProject.js";
import { ProjectModel } from "./src/models/Project.js";
import { WorkspaceJobModel } from "./src/models/WorkspaceJob.js";
import {
  killWorkspaceContainersForSession,
  startWorkspaceJobRecovery,
  waitForSessionJobsStopped,
} from "./src/services/workspace/jobs.js";

async function bootstrap(): Promise<void> {
  await connectToDatabase();

  // Phase 2 — hook "hentikan pekerjaan terkait" saat workspace ditutup
  // (close/discard/delete sesi/logout/reaper). Chat TurnReceipt TIDAK
  // disentuh di sini: reaper workspace yang menutup workspace idle/hard
  // TTL tidak boleh diam-diam mematikan chat biasa di sesi yang sama.
  // Chat dihentikan oleh jalur stop-turn (cancelWorkspaceJobsForTurn
  // dengan turnId yang dipetakan dari receipt), bukan dari hook ini.
  registerStopWorkHook(async (sessionId) => {
    try {
      const now = new Date();
      await WorkspaceJobModel.updateMany(
        { sessionId, status: "queued" },
        {
          $set: {
            status: "cancelled",
            ok: false,
            cancelledAt: now,
            finishedAt: now,
            cancelRequestedAt: now,
            error: {
              code: "WORKSPACE_JOB_CANCELLED",
              message: "Workspace ditutup sebelum job mulai.",
            },
          },
        },
      );
      await WorkspaceJobModel.updateMany(
        { sessionId, status: "running" },
        { $set: { status: "cancelling", cancelRequestedAt: now } },
      );
      // Phase 2 — pastikan writer/container benar-benar berhenti sebelum
      // `finalizeClose` menghapus folder. `kill` bersifat best-effort
      // (Docker mungkin tidak ada di node ini); `wait` memastikan job
      // keluar dari running/cancelling atau timeout. Bound 30 s
      // menjaga shutdown API tidak menggantung.
      await killWorkspaceContainersForSession(sessionId);
      await waitForSessionJobsStopped(sessionId, 30_000);
    } catch (err) {
      logger.warn(
        { err, sessionId: String(sessionId) },
        "stopWork hook failed",
      );
    }
  });

  // Phase 5 — verifikasi kepemilikan project untuk workspace_save_to_project.
  // Panggil exists() → boolean; tidak load dokumen penuh.
  registerProjectVerifier(async (userId, projectId) =>
    Boolean(await ProjectModel.exists({ _id: projectId, userId })),
  );

  // Phase 1 — reaper workspace tiap 5 menit (default). Idempoten dan
  // aman untuk multi-replica API (berbasis heartbeat basi). TIDAK
  // menyapu workdir aktif saat startup — hanya memproses workspace yang
  // idle/hard TTL lewat atau yatim. Bila WORKSPACE_ENABLED=false,
  // `reapOnce` no-op (murah).
  const workspaceReaper = startWorkspaceReaper();

  // Phase 2 — backstop recovery workspace jobs di proses API. Berjalan
  // juga ketika WORKER_ENABLED=true agar satu-satunya recovery tidak
  // hilang saat worker mati. Recovery bersifat idempoten (claim
  // atomik + fence) dan aman untuk multi-replica API.
  const workspaceJobRecovery = startWorkspaceJobRecovery();

  // §7.6: scheduler in-process (cleanup 15 menit + recovery periodic)
  // hanya berjalan bila ENABLE_IN_PROCESS_SCHEDULER=true. Bila false,
  // trigger lewat POST /internal/cron/flush-assets (CRON_SECRET) dari
  // cron eksternal.
  if (env.ENABLE_IN_PROCESS_SCHEDULER) {
    startCleanup();
    if (!env.WORKER_ENABLED) {
      startJobRecoveryScheduler();
    }
  }

  // Phase 12: when WORKER_ENABLED, the worker owns crash recovery +
  // resume. API only enqueues/persists state and serves light chat.
  if (!env.WORKER_ENABLED) {
    await resumePendingIngestion();
    await resumePendingEmbeddings();
    try {
      await recoverStaleJobs();
    } catch (err) {
      logger.warn({ err }, "recoverStaleJobs failed");
    }
  }

  const app = buildApp();
  const server = app.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        env: env.NODE_ENV,
        safetyEnabled: env.SAFETY_ENABLED,
        safetyModel: env.MODEL_SAFETY,
        inProcessScheduler: env.ENABLE_IN_PROCESS_SCHEDULER,
        workerEnabled: env.WORKER_ENABLED,
      },
      "server listening",
    );
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(
      { signal, activeStreams: activeStreamCount() },
      "shutdown initiated",
    );

    const forceTimer = setTimeout(() => {
      logger.fatal("forced exit after 15s");
      process.exit(1);
    }, 15_000);
    forceTimer.unref?.();

    server.close((closeErr) => {
      if (closeErr) logger.error({ err: closeErr }, "http server close error");
    });

    abortAllStreams();
    const drainDeadline = Date.now() + 10_000;
    while (activeStreamCount() > 0 && Date.now() < drainDeadline) {
      await new Promise<void>((r) => setTimeout(r, 100));
    }
    if (activeStreamCount() > 0) {
      logger.warn(
        { remaining: activeStreamCount() },
        "streams still active after drain",
      );
    }

    try {
      await drainIngestion(10_000);
    } catch (err) {
      logger.error({ err }, "drainIngestion error");
    }

    try {
      await closePdfEngine();
    } catch (err) {
      logger.error({ err }, "closePdfEngine error");
    }

    stopCleanup();
    stopJobRecoveryScheduler();
    workspaceJobRecovery.stop();
    try {
      await workspaceReaper.stop();
    } catch (err) {
      logger.error({ err }, "workspaceReaper.stop error");
    }

    try {
      await mongoose.disconnect();
    } catch (err) {
      logger.error({ err }, "mongo disconnect error");
    }

    clearTimeout(forceTimer);
    logger.info("shutdown complete");
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

bootstrap().catch((err: unknown) => {
  logger.fatal({ err }, "bootstrap failed");
  process.exit(1);
});
