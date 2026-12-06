// src/services/rag/turboVecClient.ts
//
// Phase 2 — Client Bun untuk service TurboVec lokal.
// Konfigurasi terpisah dari RAG_VECTOR_STORE lama. Semua mode default
// "off"; nilai selain "off" hanya aktif bila TURBOVEC_SOCKET_PATH adalah
// path absolut (validasi fail-safe). Bila mode off, client tidak
// membuka koneksi dan semua operasi mengembalikan hasil kosong / no-op.
//
// Protokol: line-delimited JSON (JSONL) di atas Unix domain socket,
// vektor dikodekan sebagai base64 little-endian Float32 untuk
// menghindari drift presisi JSON float. Chunk text tidak pernah
// dikirim ke service.

import { createConnection, type Socket } from "node:net";

export type TurboVecMode = "off" | "shadow" | "primary";

interface TurboVecConfig {
  mode: TurboVecMode;
  socketPath: string;
  timeoutMs: number;
  maxK: number;
  maxBatch: number;
  maxDim: number;
}

const MAX_DIM_HARD_LIMIT = 8192;
const HEX_OBJECT_ID = /^[a-f0-9]{24}$/i;

function positiveInt(
  raw: string | undefined,
  fallback: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0 || n > max) return fallback;
  return n;
}

function loadConfig(): TurboVecConfig {
  const rawMode = (process.env.TURBOVEC_MODE ?? "off").toLowerCase();
  const candidate: TurboVecMode =
    rawMode === "primary" || rawMode === "shadow" ? rawMode : "off";
  const socketPath = process.env.TURBOVEC_SOCKET_PATH ?? "";
  const effectiveMode: TurboVecMode =
    candidate !== "off" && socketPath.startsWith("/") ? candidate : "off";
  return {
    mode: effectiveMode,
    socketPath,
    timeoutMs: positiveInt(process.env.TURBOVEC_TIMEOUT_MS, 5000, 120_000),
    maxK: positiveInt(process.env.TURBOVEC_MAX_K, 100, 10_000),
    maxBatch: positiveInt(process.env.TURBOVEC_MAX_BATCH, 1024, 1_000_000),
    maxDim: positiveInt(
      process.env.TURBOVEC_MAX_DIM,
      MAX_DIM_HARD_LIMIT,
      MAX_DIM_HARD_LIMIT,
    ),
  };
}

function isHexObjectId(v: unknown): v is string {
  return typeof v === "string" && HEX_OBJECT_ID.test(v);
}

function encodeFloat32B64(vec: number[]): string {
  const f = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) f[i] = vec[i];
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength).toString("base64");
}

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  abortHandler?: () => void;
}

class Connection {
  private socket: Socket | null = null;
  private buffer = "";
  private pending = new Map<string, PendingRequest>();
  private seq = 0;
  private connecting: Promise<Socket> | null = null;

  async request(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<any> {
    const sock = await this.ensureConnected();
    const cfg = loadConfig();
    const id = `tq-${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("turbovec: request timeout"));
      }, cfg.timeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error("turbovec: request aborted"));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.set(id, {
        resolve,
        reject,
        timer,
        signal,
        abortHandler: onAbort,
      });
      const line = JSON.stringify({ ...payload, id }) + "\n";
      sock.write(line, "utf8", (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          if (signal && onAbort) signal.removeEventListener("abort", onAbort);
          reject(err);
        }
      });
    });
  }

  private async ensureConnected(): Promise<Socket> {
    if (this.socket && !this.socket.destroyed) return this.socket;
    if (this.connecting) return this.connecting;
    const cfg = loadConfig();
    if (!cfg.socketPath.startsWith("/")) {
      throw new Error("turbovec: TURBOVEC_SOCKET_PATH must be absolute");
    }
    this.connecting = new Promise((resolve, reject) => {
      const sock = createConnection({ path: cfg.socketPath });
      const onErr = (err: Error) => {
        this.connecting = null;
        reject(err);
      };
      sock.once("error", onErr);
      sock.once("connect", () => {
        sock.removeListener("error", onErr);
        sock.setEncoding("utf8");
        sock.on("data", (chunk: string) => this.onData(chunk));
        sock.on("close", () =>
          this.onClose(new Error("turbovec: socket closed")),
        );
        sock.on("error", (err) => this.onClose(err));
        this.socket = sock;
        this.connecting = null;
        resolve(sock);
      });
    });
    return this.connecting;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (line.trim().length === 0) continue;
      this.dispatch(line);
    }
  }

  private dispatch(line: string): void {
    let parsed: any;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const id = typeof parsed?.id === "string" ? parsed.id : null;
    if (!id) return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (pending.signal && pending.abortHandler) {
      pending.signal.removeEventListener("abort", pending.abortHandler);
    }
    if (parsed.ok === false) {
      pending.reject(new Error(String(parsed.error ?? "turbovec: error")));
    } else {
      pending.resolve(parsed);
    }
  }

  private onClose(err: Error): void {
    this.socket = null;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      if (p.signal && p.abortHandler) {
        p.signal.removeEventListener("abort", p.abortHandler);
      }
      p.reject(err);
    }
    this.pending.clear();
  }

  close(): void {
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }
}

export interface TurboVecHit {
  chunkId: string;
  fileId: string;
  idx: number;
  sim: number;
}

export interface TurboVecSearchInput {
  sessionId: string;
  embeddingModel: string;
  dim: number;
  query: number[];
  fileIds: string[];
  k: number;
  signal?: AbortSignal;
}

export interface ReplaceShardInput {
  sessionId: string;
  fileId: string;
  embeddingModel: string;
  dim: number;
  chunkIds: string[];
  idx: number[];
  vectors: number[][];
  signal?: AbortSignal;
}

export interface DropShardInput {
  sessionId: string;
  fileId: string;
  signal?: AbortSignal;
}

export class TurboVecClient {
  private conn = new Connection();

  get mode(): TurboVecMode {
    return loadConfig().mode;
  }

  isEnabled(): boolean {
    return this.mode !== "off";
  }

  async health(signal?: AbortSignal): Promise<{ ok: true; version: string }> {
    const res = await this.conn.request({ cmd: "health" }, signal);
    if (res?.ok !== true) throw new Error("turbovec: health failed");
    return { ok: true, version: String(res.version ?? "unknown") };
  }

  async listFiles(input: {
    sessionId: string;
    embeddingModel: string;
    signal?: AbortSignal;
  }): Promise<Array<{ fileId: string; count: number; dim: number }>> {
    if (!this.isEnabled()) return [];
    if (!isHexObjectId(input.sessionId))
      throw new Error("turbovec: invalid sessionId");
    const res = await this.conn.request(
      {
        cmd: "list_files",
        sessionId: input.sessionId,
        embeddingModel: input.embeddingModel,
      },
      input.signal,
    );
    if (!Array.isArray(res?.files))
      throw new Error("turbovec: malformed list_files");
    const out: Array<{ fileId: string; count: number; dim: number }> = [];
    for (const row of res.files) {
      if (!row || typeof row !== "object") continue;
      if (!isHexObjectId(row.fileId)) continue;
      if (
        typeof row.count !== "number" ||
        !Number.isInteger(row.count) ||
        row.count < 0
      )
        continue;
      if (
        typeof row.dim !== "number" ||
        !Number.isInteger(row.dim) ||
        row.dim <= 0
      )
        continue;
      out.push({ fileId: row.fileId, count: row.count, dim: row.dim });
    }
    return out;
  }

  async search(input: TurboVecSearchInput): Promise<TurboVecHit[]> {
    if (!this.isEnabled()) return [];
    if (input.signal?.aborted) return [];
    const cfg = loadConfig();
    if (!isHexObjectId(input.sessionId))
      throw new Error("turbovec: invalid sessionId");
    if (
      !Number.isInteger(input.dim) ||
      input.dim <= 0 ||
      input.dim > cfg.maxDim
    ) {
      throw new Error("turbovec: invalid dim");
    }
    if (!Array.isArray(input.query) || input.query.length !== input.dim) {
      throw new Error("turbovec: query dim mismatch");
    }
    for (const n of input.query) {
      if (typeof n !== "number" || !Number.isFinite(n)) {
        throw new Error("turbovec: query contains non-finite values");
      }
    }
    if (!Array.isArray(input.fileIds) || !input.fileIds.every(isHexObjectId)) {
      throw new Error("turbovec: invalid fileIds");
    }
    if (input.fileIds.length === 0) return [];
    const k = Math.min(Math.max(1, Math.trunc(input.k)), cfg.maxK);
    const res = await this.conn.request(
      {
        cmd: "search",
        sessionId: input.sessionId,
        embeddingModel: input.embeddingModel,
        dim: input.dim,
        queryB64: encodeFloat32B64(input.query),
        fileIds: input.fileIds,
        k,
      },
      input.signal,
    );
    if (!Array.isArray(res?.results))
      throw new Error("turbovec: malformed search");
    const hits: TurboVecHit[] = [];
    for (const raw of res.results) {
      if (!raw || typeof raw !== "object") continue;
      if (!isHexObjectId(raw.chunkId) || !isHexObjectId(raw.fileId)) continue;
      if (
        typeof raw.idx !== "number" ||
        !Number.isInteger(raw.idx) ||
        raw.idx < 0
      )
        continue;
      if (typeof raw.sim !== "number" || !Number.isFinite(raw.sim)) continue;
      hits.push({
        chunkId: raw.chunkId,
        fileId: raw.fileId,
        idx: raw.idx,
        sim: raw.sim,
      });
    }
    return hits;
  }

  async replaceShard(input: ReplaceShardInput): Promise<void> {
    if (!this.isEnabled()) return;
    const cfg = loadConfig();
    if (!isHexObjectId(input.sessionId) || !isHexObjectId(input.fileId)) {
      throw new Error("turbovec: invalid sessionId/fileId");
    }
    if (
      !Number.isInteger(input.dim) ||
      input.dim <= 0 ||
      input.dim > cfg.maxDim
    ) {
      throw new Error("turbovec: invalid dim");
    }
    const n = input.vectors.length;
    if (n !== input.chunkIds.length || n !== input.idx.length) {
      throw new Error("turbovec: vector/chunkIds/idx length mismatch");
    }
    if (n === 0) {
      await this.dropShard({
        sessionId: input.sessionId,
        fileId: input.fileId,
        signal: input.signal,
      });
      return;
    }
    // Serialize vectors as base64 float32 to preserve precision.
    const encoded: string[] = new Array(n);
    for (let i = 0; i < n; i += 1) {
      const vec = input.vectors[i];
      if (!Array.isArray(vec) || vec.length !== input.dim) {
        throw new Error(`turbovec: vector ${i} dim mismatch`);
      }
      encoded[i] = encodeFloat32B64(vec);
    }
    const begin = await this.conn.request(
      {
        cmd: "stage_begin",
        sessionId: input.sessionId,
        fileId: input.fileId,
        embeddingModel: input.embeddingModel,
        dim: input.dim,
      },
      input.signal,
    );
    const stageId = begin?.stageId;
    if (typeof stageId !== "string")
      throw new Error("turbovec: stage_begin failed");
    try {
      for (let off = 0; off < n; off += cfg.maxBatch) {
        const end = Math.min(n, off + cfg.maxBatch);
        await this.conn.request(
          {
            cmd: "stage_batch",
            stageId,
            chunkIds: input.chunkIds.slice(off, end),
            idx: input.idx.slice(off, end),
            vectorsB64: encoded.slice(off, end),
          },
          input.signal,
        );
      }
      await this.conn.request({ cmd: "stage_commit", stageId }, input.signal);
    } catch (err) {
      try {
        await this.conn.request({ cmd: "stage_abort", stageId });
      } catch {
        /* best-effort abort */
      }
      throw err;
    }
  }

  async dropShard(input: DropShardInput): Promise<void> {
    if (!this.isEnabled()) return;
    if (!isHexObjectId(input.sessionId) || !isHexObjectId(input.fileId)) {
      throw new Error("turbovec: invalid sessionId/fileId");
    }
    await this.conn.request(
      { cmd: "drop_shard", sessionId: input.sessionId, fileId: input.fileId },
      input.signal,
    );
  }

  close(): void {
    this.conn.close();
  }
}

let singleton: TurboVecClient | null = null;

export function getTurboVecClient(): TurboVecClient {
  if (!singleton) singleton = new TurboVecClient();
  return singleton;
}

/** Test hook — reset singleton and cached config so env is re-read. */
export function __resetTurboVecClientForTests(): void {
  if (singleton) singleton.close();
  singleton = null;
}
