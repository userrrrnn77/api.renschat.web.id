// src/services/chat/sse.ts
import type { Response } from "express";
import { logger } from "../../config/logger.js";

export interface SseSender {
  /**
   * Phase 7b — `seq` opsional menyertakan baris `id: <seq>` pada frame
   * live. Nilainya harus sama dengan urutan `appendTurnEvent` untuk
   * receipt yang sama agar klien bisa mengirim `Last-Event-ID` dan
   * menerima replay parsial. Bila `seq` undefined (mis. tidak ada
   * receipt), frame tidak membawa `id` dan klien jatuh ke pair recovery.
   */
  send: (event: string, data: unknown, seq?: number) => void;
  ping: () => void;
  /** Opsional: id pesan assistant untuk fallback terminal saat backpressure. */
  setMessageId?: (id: string) => void;
}

export type ResearchLocale = "id" | "en";

export type ResearchStepState =
  | "pending"
  | "running"
  | "done"
  | "failed"
  | "skipped";

export type ResearchRunState =
  | "running"
  | "done"
  | "failed"
  | "skipped"
  | "cancelled";

export interface ResearchStepProgress {
  stepId: string;
  revision: number;
  index: number;
  label: string;
  state: ResearchStepState;
  parentStepId?: string;
}

export interface ResearchProgressEvent {
  type: "research.progress";
  runId: string;
  sessionId: string;
  taskTitle: string;
  locale: ResearchLocale;
  revision: number;
  sequence: number;
  state: ResearchRunState;
  currentLabel: string | null;
  steps: ResearchStepProgress[];
  timestamp: string;
}

export function emitResearchProgress(
  send: (event: string, data: unknown) => void,
  payload: ResearchProgressEvent,
): void {
  send("research.progress", payload);
}

export function setupSseHeaders(res: Response): void {
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
}

export function createSseSender(res: Response): SseSender {
  const writable = (): boolean => !res.writableEnded && !res.destroyed;
  let messageId = "";

  const writeFrame = (
    event: string,
    data: unknown,
    seq?: number,
  ): void => {
    try {
      if (seq !== undefined) {
        res.write(
          `id: ${seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
        );
      } else {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    } catch {
      // Client disconnected mid-write; ignore.
    }
  };

  return {
    setMessageId: (id) => {
      messageId = id;
    },
    send: (event, data, seq) => {
      if (!writable()) return;
      if (res.writableLength > 256 * 1024) {
        // Backpressure: jangan destroy diam-diam. Beri tahu klien lewat
        // event error + message.end (best-effort; socket akan ditutup),
        // catat log, lalu destroy. Sisa `send` setelah ini akan menjadi
        // no-op karena `res.destroyed` true.
        logger.warn(
          { event, writableLength: res.writableLength, messageId },
          "sse backpressure exceeded; emitting terminal error then destroy",
        );
        writeFrame("error", {
          code: "BACKPRESSURE",
          message:
            "Koneksi lambat. Stream dihentikan; muat ulang untuk melanjutkan.",
        });
        writeFrame("message.end", {
          messageId: messageId.length > 0 ? messageId : "unknown",
          status: "error",
          usage: null,
        });
        res.destroy();
        return;
      }
      writeFrame(event, data, seq);
    },
    ping: () => {
      if (!writable()) return;
      try {
        res.write(": ping\n\n");
      } catch {
        // ignore
      }
    },
  };
}

export function startPing(
  sse: SseSender,
  intervalMs = 15_000,
): ReturnType<typeof setInterval> {
  const timer = setInterval(() => sse.ping(), intervalMs);
  timer.unref?.();
  return timer;
}

export type MediaProgressStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface MediaProgressEvent {
  jobId: string;
  engine: "flux2" | "flux3" | "cosmos" | "python";
  kind: "image" | "video";
  status: MediaProgressStatus;
  message?: string;
}

/**
 * Emit event SSE `media.progress` (§14.2). Bukan block — progres media
 * tampil sebagai indikator pada pesan yang sedang streaming. Dipanggil
 * tool media selama menunggu job (heartbeat ≤15 dtk, §14.3).
 */
export function emitMediaProgress(
  send: (event: string, data: unknown) => void,
  payload: MediaProgressEvent,
): void {
  send("media.progress", payload);
}
