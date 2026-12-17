// Subprocess dengan drain paralel, output terbatas, deadline, dan abort.
export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  aborted: boolean;
  /** Binary tidak ada di host ini. */
  missing: boolean;
}

export interface ExecOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
}

// Tetap drain sampai EOF walau sudah penuh, supaya pipe tidak macet.
async function readBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || truncated) continue;
      const room = maxBytes - total;
      if (value.length > room) {
        chunks.push(value.subarray(0, room));
        total += room;
        truncated = true;
        continue;
      }
      chunks.push(value);
      total += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}

export async function execBounded(
  cmd: string[],
  opts: ExecOptions = {},
): Promise<ExecResult> {
  const { signal, timeoutMs, maxBytes = 64 * 1024 } = opts;
  const empty: ExecResult = {
    code: -1,
    stdout: "",
    stderr: "",
    truncated: false,
    aborted: false,
    missing: false,
  };
  if (signal?.aborted) return { ...empty, aborted: true };

  const spawn = () =>
    Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  let proc: ReturnType<typeof spawn>;
  try {
    proc = spawn();
  } catch (err) {
    return {
      ...empty,
      stderr: err instanceof Error ? err.message : String(err),
      missing: (err as NodeJS.ErrnoException).code === "ENOENT",
    };
  }

  let aborted = false;
  const kill = (): void => {
    aborted = true;
    proc.kill("SIGKILL");
  };
  const timer = timeoutMs ? setTimeout(kill, timeoutMs) : undefined;
  signal?.addEventListener("abort", kill, { once: true });
  try {
    const [code, out, err] = await Promise.all([
      proc.exited,
      readBounded(proc.stdout, maxBytes),
      readBounded(proc.stderr, maxBytes),
    ]);
    return {
      code,
      stdout: out.text,
      stderr: err.text,
      truncated: out.truncated || err.truncated,
      aborted,
      missing: false,
    };
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", kill);
  }
}

export function dockerCli(
  args: string[],
  opts: ExecOptions = {},
): Promise<ExecResult> {
  return execBounded(["docker", ...args], opts);
}
