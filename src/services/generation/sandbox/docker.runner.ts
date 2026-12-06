// src/services/generation/sandbox/docker.runner.ts
import { chmod, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { join } from "node:path";
import { env } from "../../../config/env.js";
import { logger } from "../../../config/logger.js";
import { AppError } from "../../../middleware/error.js";
import type {
  SandboxRunner,
  SandboxRunResult,
  SandboxScriptInput,
} from "./sandbox.types.js";

const MAX_OUTPUT = 64 * 1024;

/**
 * Shell command dijalankan di dalam container (§13.5). Perintah ffmpeg
 * FIXED — model tidak bisa mengubahnya. Frame count di-echo untuk di-parse
 * backend; kalau python gagal, `set -e` menghentikan shell sebelum ffmpeg.
 */
const CONTAINER_SCRIPT = [
  "set -e",
  "mkdir -p /work/frames",
  "python /work/script.py",
  "COUNT=$(ls /work/frames/frame_*.png 2>/dev/null | wc -l)",
  'echo "FRAMES_PRODUCED=$COUNT"',
  'ffmpeg -y -framerate "$FPS" -i /work/frames/frame_%05d.png ' +
    "-c:v libx264 -pix_fmt yuv420p -movflags +faststart -crf 23 -preset veryfast " +
    "/work/out.mp4",
].join("\n");

/**
 * Bun.spawn return type untuk `stdout`/`stderr` adalah union
 * `number | ReadableStream<Uint8Array<ArrayBuffer>> | undefined`. Kita
 * selalu set `"pipe"` → runtime dijamin stream, tapi TS butuh narrowing.
 * Defensive: kalau bukan stream, kembalikan "" daripada crash.
 */
async function readStreamAsText(stream: unknown): Promise<string> {
  if (stream instanceof ReadableStream) {
    const buf = await new Response(stream).arrayBuffer();
    return Buffer.from(buf).toString("utf-8").slice(0, MAX_OUTPUT);
  }
  return "";
}

/**
 * Total byte rekursif workdir (script + frames + out.mp4). Symlink diabaikan
 * (dianggap 0) untuk menghindari traversal keluar workdir.
 */
async function dirSize(dir: string): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const e of entries) {
    const p = join(dir, e.name);
    try {
      if (e.isDirectory()) total += await dirSize(p);
      else if (e.isFile()) total += (await stat(p)).size;
    } catch {
      // ignore
    }
  }
  return total;
}

/**
 * Jalankan script Python di container terisolasi (§13.2). Flag isolasi
 * WAJIB dipertahankan. Workdir di-mount /work rw supaya out.mp4 terlihat
 * di host setelah container exit; budget byte ditegakkan oleh monitor
 * 250ms + post-run check yang meliputi seluruh ruang tulis (script.py,
 * frames/, out.mp4). Kalau melebihi, out.mp4 dihapus dan ok=false.
 *
 * Note UID: `-u 65534:65534` (nobody). Host workdir/frames di-chmod 0777
 * supaya nobody bisa menulis. Script read-only 0644 tetap terbaca.
 */
export class DockerSandboxRunner implements SandboxRunner {
  async run(
    input: SandboxScriptInput,
    signal?: AbortSignal,
  ): Promise<SandboxRunResult> {
    await mkdir(input.workdir, { recursive: true });
    await chmod(input.workdir, 0o777);
    const framesDir = join(input.workdir, "frames");
    await mkdir(framesDir, { recursive: true });
    await chmod(framesDir, 0o777);
    await writeFile(join(input.workdir, "script.py"), input.script, {
      mode: 0o644,
    });

    const runId = crypto.randomUUID();
    const containerName = `renschat-sandbox-${runId}`;
    const maxWorkdirBytes = Math.floor(
      Math.min(
        input.maxWorkdirBytes ?? env.SANDBOX_MAX_WORK_BYTES,
        env.SANDBOX_MAX_WORK_BYTES,
      ),
    );

    const args = [
      "create",
      "--name",
      containerName,
      "--network",
      "none",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,size=64m",
      "--memory",
      "512m",
      "--cpus",
      "1",
      "--pids-limit",
      "128",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--ulimit",
      "nofile=64:64",
      "-u",
      "65534:65534",
      "-v",
      `${input.workdir}:/work:rw`,
      "-w",
      "/work",
      "-e",
      `WIDTH=${input.width}`,
      "-e",
      `HEIGHT=${input.height}`,
      "-e",
      `FPS=${input.fps}`,
      "-e",
      `DURATION=${input.duration}`,
      "-e",
      `TOTAL_FRAMES=${input.totalFrames}`,
      "-e",
      "FRAMES_DIR=/work/frames",
      env.SANDBOX_IMAGE,
      "sh",
      "-c",
      CONTAINER_SCRIPT,
    ];

    let proc: ReturnType<typeof Bun.spawn> | null = null;
    let killed = false;
    let containerCreated = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const removeContainer = async (): Promise<void> => {
      try {
        await Bun.spawn(["docker", "rm", "-f", containerName], {
          stdout: "ignore",
          stderr: "ignore",
          stdin: "ignore",
        }).exited;
      } catch {
        // ignore
      }
    };

    const killContainer = (): void => {
      killed = true;
      try {
        proc?.kill("SIGKILL");
      } catch {
        // ignore
      }
      void removeContainer();
    };

    const onExternalAbort = (): void => killContainer();
    if (signal) {
      if (signal.aborted) killContainer();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    // Byte budget monitor: 250ms polling di host terhadap bind-mounted
    // /work. Post-run check menutup celah sisa tulisan. Kalau melebihi
    // budget, out.mp4 dihapus dan ok=false (fail-closed).
    let sizeExceeded = false;
    let sizeMonitorStopped = false;
    let sizeMonitorRunning = false;
    const sizeMonitor = setInterval(async () => {
      if (sizeMonitorStopped || sizeMonitorRunning) return;
      sizeMonitorRunning = true;
      try {
        const total = await dirSize(input.workdir);
        if (total > maxWorkdirBytes && !sizeExceeded) {
          sizeExceeded = true;
          logger.warn(
            { containerName, totalBytes: total, maxWorkdirBytes },
            "sandbox workdir byte budget exceeded",
          );
          killContainer();
        }
      } catch {
        // ignore
      } finally {
        sizeMonitorRunning = false;
      }
    }, 250);
    sizeMonitor.unref?.();

    try {
      const createProc = Bun.spawn(["docker", ...args], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
      });
      const createExit = await createProc.exited;
      const createErr = await readStreamAsText(createProc.stderr);
      if (createExit !== 0) {
        logger.error({ createExit, createErr }, "docker create failed");
        throw new AppError(
          "PROVIDER_ERROR",
          502,
          "Sandbox tidak tersedia di server ini.",
        );
      }
      containerCreated = true;

      const startedProc = Bun.spawn(
        ["docker", "start", "-a", containerName],
        {
          stdout: "pipe",
          stderr: "pipe",
          stdin: "ignore",
        },
      );
      proc = startedProc;

      timer = setTimeout(killContainer, env.SANDBOX_TIMEOUT_MS);
      timer.unref?.();
      if (signal?.aborted) killContainer();

      const exitCode = await startedProc.exited;
      const stdout = await readStreamAsText(startedProc.stdout);
      const stderr = await readStreamAsText(startedProc.stderr);

      const frameMatch = stdout.match(/FRAMES_PRODUCED=(\d+)/);
      const framesProduced =
        frameMatch !== null ? Number.parseInt(frameMatch[1], 10) : 0;

      // Post-run: cek total workdir termasuk out.mp4 (bind mount, terlihat
      // di host). Kalau melebihi budget, hapus out.mp4 dan fail-closed.
      const totalBytes = await dirSize(input.workdir);
      if (totalBytes > maxWorkdirBytes) {
        sizeExceeded = true;
      }

      const mp4Candidate = join(input.workdir, "out.mp4");
      let mp4Path: string | null = null;
      if (sizeExceeded) {
        await rm(mp4Candidate, { force: true }).catch(() => {});
      } else {
        try {
          const s = await stat(mp4Candidate);
          if (s.size > 0) mp4Path = mp4Candidate;
        } catch {
          mp4Path = null;
        }
      }

      const aborted = signal?.aborted === true;
      const ok =
        exitCode === 0 &&
        !killed &&
        !aborted &&
        !sizeExceeded &&
        mp4Path !== null;

      return {
        ok,
        exitCode: killed || aborted ? -1 : exitCode,
        stdout,
        stderr:
          sizeExceeded && stderr.trim().length === 0
            ? `workdir exceeded ${maxWorkdirBytes} bytes`
            : stderr,
        timeoutKilled: killed,
        framesProduced,
        mp4Path,
        workdir: input.workdir,
      };
    } catch (err) {
      if (err instanceof AppError) throw err;
      logger.error({ err }, "docker sandbox failed");
      throw new AppError(
        "PROVIDER_ERROR",
        502,
        "Sandbox tidak tersedia di server ini.",
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      sizeMonitorStopped = true;
      clearInterval(sizeMonitor);
      signal?.removeEventListener("abort", onExternalAbort);
      if (containerCreated) await removeContainer();
    }
  }
}
