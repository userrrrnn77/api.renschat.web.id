// src/services/chat/turnActivity.ts

/**
 * Phase 1 — sumber bentuk data `activity` (opsional per pesan assistant)
 * plus akumulator murni (tanpa I/O) untuk mengubah transisi start/end
 * menjadi payload SSE `activity.upsert` dan snapshot untuk persistensi.
 *
 * Kontrak:
 * - kind     = "thinking" | "tool"
 * - state    = "running" | "done" | "failed" | "stopped"
 * - order    = integer naik untuk entri baru (0,1,2,…)
 * - beforeIndex = jumlah blok publik yang SUDAH DIMULAI saat entri
 *   muncul (0 = sebelum blok pertama). Termasuk blok atomic.
 * - ID stabil per aktivitas: tool pakai `tool:${callId}`; thinking pakai
 *   `thinking:${seq}` yang hanya dibuat saat start benar-benar dikirim.
 *
 * Replay/merge:
 * - `startTool` dengan `callId` yang sama idempoten (mengembalikan id lama,
 *   tidak membuat entri baru).
 * - `endThinking`/`endTool` idempoten: transisi terminal pertama menang,
 *   panggilan berulang tidak mengubah state/durationMs.
 * - `endThinking`/`endTool` tanpa start = no-op (tidak membuat entri phantom,
 *   memenuhi aturan `thinking.end durationMs=0 tanpa start`).
 *
 * Payload publik HANYA metadata terpilih: `{id, order, beforeIndex, kind,
 * state, durationMs?, toolName?}`. Tidak memuat argumen tool, raw thoughts,
 * tool result, signed URL, atau ringkasan tool mentah.
 *
 * Wire example (aktual, dua siklus thinking/tool + satu blok atomik):
 *
 *   event: activity.upsert
 *   data: {"id":"thinking:0","order":0,"beforeIndex":0,"kind":"thinking","state":"running"}
 *   event: thinking.delta
 *   data: {"delta":"…"}
 *   event: activity.upsert
 *   data: {"id":"thinking:0","order":0,"beforeIndex":0,"kind":"thinking","state":"done","durationMs":842}
 *   event: thinking.end
 *   data: {"durationMs":842}
 *
 *   event: activity.upsert
 *   data: {"id":"tool:call-ea1a77de-0937-416b-940e-a9419e6463fd","order":1,"beforeIndex":0,"kind":"tool","toolName":"render_table","state":"running"}
 *   event: tool.start
 *   data: {"callId":"call-ea1a77de-0937-416b-940e-a9419e6463fd","name":"render_table"}
 *   event: block.start
 *   data: {"index":0,"block":{"type":"table", ...}}
 *   event: block.end
 *   data: {"index":0,"block":{"type":"table", ...}}
 *   event: tool.end
 *   data: {"callId":"call-ea1a77de-0937-416b-940e-a9419e6463fd","ok":true,"summary":"render_table ok"}
 *   event: activity.upsert
 *   data: {"id":"tool:call-ea1a77de-0937-416b-940e-a9419e6463fd","order":1,"beforeIndex":0,"kind":"tool","toolName":"render_table","state":"done","durationMs":1240}
 *
 *   event: activity.upsert
 *   data: {"id":"thinking:1","order":2,"beforeIndex":1,"kind":"thinking","state":"running"}
 *   event: thinking.delta
 *   data: {"delta":"…"}
 *   event: activity.upsert
 *   data: {"id":"thinking:1","order":2,"beforeIndex":1,"kind":"thinking","state":"done","durationMs":120}
 *   event: thinking.end
 *   data: {"durationMs":120}
 *
 *   event: block.start
 *   data: {"index":1,"block":{"type":"text","markdown":""}}
 *   event: block.delta
 *   data: {"index":1,"delta":"Tabel perbandingan ketiga framework tersebut sudah ditampilkan di atas."}
 *   event: block.end
 *   data: {"index":1,"block":{"type":"text","markdown":"Tabel perbandingan ketiga framework tersebut sudah ditampilkan di atas."}}
 *
 *   event: message.end
 *   data: {"messageId":"6af5d0254636510c41dff408","status":"done","usage":null}
 */

export type ActivityKind = "thinking" | "tool" | "drafting";
export type ActivityState = "running" | "done" | "failed" | "stopped";

/**
 * Phase 5 — job status advertised on `workspace_check` steps. `pending`
 * is a presentation hint (SSE turn ended, job still in flight) — it is
 * not a real `WorkspaceJobStatus` value. FE reconciles via
 * `GET /api/jobs/workspace/:id/output` and then patches to a terminal
 * status.
 */
export type ActivityJobStatus =
  | "queued"
  | "running"
  | "cancelling"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "expired"
  | "pending";

export interface TurnActivity {
  id: string;
  order: number;
  beforeIndex: number;
  kind: ActivityKind;
  state: ActivityState;
  durationMs?: number;
  toolName?: string;
  /**
   * Phase 2 — kalimat progres publik terakhir pada langkah ini.
   * Hanya diisi oleh server (bukan string model bebas). Client menampilkan
   * "Dikerjakan selama …" bila `totalDurationMs` tersedia.
   */
  publicText?: string;
  /** Phase 2/5 — naik setiap field berubah; untuk dedupe/replay. */
  revision?: number;
  /** Phase 2 — total durasi turn; hanya diisi pada snapshot terminal. */
  totalDurationMs?: number;

  // ── Phase 5 — step detail for FE (optional, additive) ────────────────
  /** Safe subject: validated relative path, profile, or safe file name. */
  subject?: string;
  /** Command or verb, e.g. "write", "bun test", "tsc --noEmit". */
  command?: string;
  /** Runner exit code (workspace_check only; null for pure file ops). */
  exitCode?: number | null;
  /** Bounded, sanitized log (head/tail). Never raw args, secrets, paths. */
  output?: string;
  /** Job id (workspace_check only). */
  jobId?: string;
  /** Job status (workspace_check only); see `ActivityJobStatus`. */
  jobStatus?: ActivityJobStatus;
}

/**
 * Phase 5 — patch applied to an existing step. All fields are optional;
 * only provided fields are updated. `state` is intentionally NOT included
 * here — terminal transitions still flow through `endTool`.
 */
export interface ActivityStepPatch {
  subject?: string;
  command?: string;
  exitCode?: number | null;
  output?: string;
  jobId?: string;
  jobStatus?: ActivityJobStatus;
}

export const ACTIVITY_KINDS: readonly ActivityKind[] = [
  "thinking",
  "tool",
  "drafting",
] as const;
export const ACTIVITY_STATES: readonly ActivityState[] = [
  "running",
  "done",
  "failed",
  "stopped",
] as const;

/**
 * Batas metadata per turn. Menghormati jumlah iterasi/tool aktual:
 * entri yang sudah terbuka tetap boleh ditutup walau cap tercapai.
 */
export const DEFAULT_ACTIVITY_CAP = 64;

export type ActivitySend = (
  event: "activity.upsert",
  data: TurnActivity,
) => void;

export interface TurnActivityAccumulatorOptions {
  /** Pengirim SSE. Opsional — akumulator bisa dipakai murni untuk tes. */
  send?: ActivitySend;
  /** Batas metadata per turn. Default `DEFAULT_ACTIVITY_CAP`. */
  cap?: number;
  /** Sumber waktu. Default `Date.now`. */
  now?: () => number;
}

export type ActivityCloseState = "done" | "failed" | "stopped";

interface RunningActivity {
  readonly id: string;
  readonly order: number;
  readonly beforeIndex: number;
  readonly kind: ActivityKind;
  readonly toolName?: string;
  startedAt: number;
}

const isTerminal = (s: ActivityState): boolean =>
  s === "done" || s === "failed" || s === "stopped";

export class TurnActivityAccumulator {
  private readonly running = new Map<string, RunningActivity>();
  private readonly entries = new Map<string, TurnActivity>();
  private readonly orderList: TurnActivity[] = [];
  private nextOrder = 0;
  private nextThinkingSeq = 0;
  private nextDraftingSeq = 0;
  private capped = false;
  private closed = false;
  private readonly startedAt: number;
  private readonly cap: number;
  private readonly now: () => number;
  private readonly send?: ActivitySend;

  constructor(opts: TurnActivityAccumulatorOptions = {}) {
    this.cap = Math.max(1, opts.cap ?? DEFAULT_ACTIVITY_CAP);
    this.now = opts.now ?? Date.now;
    this.send = opts.send;
    this.startedAt = this.now();
  }

  /** Jumlah entri yang sudah dibuat (termasuk yang terbuka). */
  get size(): number {
    return this.orderList.length;
  }

  /** Apakah masih ada entri running. */
  hasRunning(): boolean {
    return this.running.size > 0;
  }

  /** Snapshot untuk persistensi. Urut naik by `order`. */
  snapshot(): TurnActivity[] {
    return this.orderList.map((e) => ({ ...e }));
  }

  /**
   * Mulai aktivitas thinking. Mengembalikan id stabil, atau `null` bila
   * cap tercapai. Satu iterasi yang benar-benar mengirim start = satu id.
   * `publicStarted` = `BlockEmitter.startedCount` (blok publik yang sudah
   * DIMULAI, termasuk atomic).
   */
  startThinking(publicStarted: number): string | null {
    if (!this.acceptNew()) return null;
    const id = `thinking:${this.nextThinkingSeq++}`;
    this.insertRunning({
      id,
      order: this.nextOrder++,
      beforeIndex: Math.max(0, publicStarted),
      kind: "thinking",
    });
    return id;
  }

  /**
   * Tutup thinking. Idempoten terhadap transisi terminal. Tanpa start
   * yang cocok = no-op (tidak membuat aktivitas phantom).
   */
  endThinking(id: string | null, state: ActivityCloseState = "done"): void {
    if (!id) return;
    this.close(id, "thinking", state);
  }

  /**
   * Mulai tool. `callId` dipakai dengan namespace `tool:${callId}`.
   * Replay dengan `callId` sama mengembalikan id lama tanpa duplikasi.
   * Mengembalikan `null` bila cap tercapai.
   */
  startTool(
    callId: string,
    toolName: string,
    publicStarted: number,
  ): string | null {
    if (!callId) return null;
    const id = `tool:${callId}`;
    if (this.entries.has(id)) return id; // replay idempoten
    // Tool nyata menggantikan langkah drafting/analisis yang sedang aktif.
    this.closeRunningOfKind("drafting", "done");
    if (!this.acceptNew()) return null;
    this.insertRunning({
      id,
      order: this.nextOrder++,
      beforeIndex: Math.max(0, publicStarted),
      kind: "tool",
      toolName,
    });
    return id;
  }

  /** Tutup tool. Idempoten terhadap transisi terminal. */
  endTool(callId: string | null, state: ActivityCloseState = "done"): void {
    if (!callId) return;
    this.close(`tool:${callId}`, "tool", state);
  }

  /**
   * Phase 5 — patch a step's detail fields (subject/command/exitCode/
   * output/jobId/jobStatus) without ever changing `state` or
   * `beforeIndex`. Bumps `revision` monotonically and re-emits via the
   * configured sender. Safe to call after terminal close: it can only
   * fill late detail (e.g. post-turn reconciliation) — it will not
   * revive a stopped/done/failed step.
   */
  patchStep(id: string, patch: ActivityStepPatch): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    let changed = false;
    if (patch.subject !== undefined && patch.subject !== entry.subject) {
      entry.subject = patch.subject;
      changed = true;
    }
    if (patch.command !== undefined && patch.command !== entry.command) {
      entry.command = patch.command;
      changed = true;
    }
    if (patch.exitCode !== undefined && patch.exitCode !== entry.exitCode) {
      entry.exitCode = patch.exitCode;
      changed = true;
    }
    if (patch.output !== undefined && patch.output !== entry.output) {
      entry.output = patch.output;
      changed = true;
    }
    if (patch.jobId !== undefined && patch.jobId !== entry.jobId) {
      entry.jobId = patch.jobId;
      changed = true;
    }
    if (patch.jobStatus !== undefined && patch.jobStatus !== entry.jobStatus) {
      entry.jobStatus = patch.jobStatus;
      changed = true;
    }
    if (!changed) return;
    entry.revision = (entry.revision ?? 0) + 1;
    this.emit(entry);
  }

  /**
   * Tutup semua entri yang masih running sesuai hasil sebenarnya.
   * Dipanggil sebelum snapshot untuk persistensi normal / stop / error /
   * partial. Entri yang sudah terminal tidak disentuh (idempoten).
   */
  closeAll(state: ActivityCloseState): void {
    if (this.closed) return;
    this.closed = true;
    const total = Math.max(0, this.now() - this.startedAt);
    for (const running of [...this.running.values()]) {
      const entry = this.entries.get(running.id);
      if (entry) entry.totalDurationMs = total;
      this.closeRunning(running, state);
    }
    this.running.clear();
    for (const entry of this.orderList) {
      if (entry.totalDurationMs === undefined) entry.totalDurationMs = total;
    }
  }

  /**
   * Phase 2 — update kalimat progres publik pada langkah aktif.
   * Bila ada langkah running, ganti `publicText` dan naikkan `revision`.
   * Bila tidak ada, buat langkah `drafting` pada anchor blok saat ini.
   * Server yang menentukan id/order/beforeIndex; model hanya memberi kalimat.
   */
  setNarration(text: string, publicStarted: number): void {
    if (!text) return;
    const running = this.getLastRunning();
    if (running) {
      const entry = this.entries.get(running.id);
      if (!entry) return;
      if (entry.publicText === text) return;
      entry.publicText = text;
      entry.revision = (entry.revision ?? 0) + 1;
      this.emit(entry);
      return;
    }
    this.startDrafting(publicStarted, text);
  }

  private startDrafting(
    publicStarted: number,
    initialText: string,
  ): string | null {
    if (!this.acceptNew()) return null;
    const id = `drafting:${this.nextDraftingSeq++}`;
    this.insertRunning({
      id,
      order: this.nextOrder++,
      beforeIndex: Math.max(0, publicStarted),
      kind: "drafting",
      publicText: initialText,
    });
    return id;
  }

  private getLastRunning(): RunningActivity | null {
    let last: RunningActivity | null = null;
    for (const running of this.running.values()) {
      if (!last || running.order > last.order) last = running;
    }
    return last;
  }

  private closeRunningOfKind(
    kind: ActivityKind,
    state: ActivityCloseState,
  ): void {
    for (const running of [...this.running.values()]) {
      if (running.kind === kind) {
        this.closeRunning(running, state);
        this.running.delete(running.id);
      }
    }
  }

  // ── internals ────────────────────────────────────────────────────

  private acceptNew(): boolean {
    if (this.capped) return false;
    if (this.orderList.length >= this.cap) {
      this.capped = true;
      return false;
    }
    return true;
  }

  private insertRunning(
    input: Omit<RunningActivity, "startedAt"> & {
      publicText?: string;
    },
  ): void {
    const startedAt = this.now();
    const { publicText, ...rest } = input;
    const running: RunningActivity = { ...rest, startedAt };
    this.running.set(input.id, running);
    const entry: TurnActivity = {
      id: input.id,
      order: input.order,
      beforeIndex: input.beforeIndex,
      kind: input.kind,
      state: "running",
      ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
      ...(publicText !== undefined
        ? { publicText, revision: 0 }
        : {}),
    };
    this.entries.set(input.id, entry);
    this.orderList.push(entry);
    this.emit(entry);
  }

  private close(
    id: string,
    expectedKind: ActivityKind,
    state: ActivityCloseState,
  ): void {
    const running = this.running.get(id);
    if (!running) return; // no-start → jangan buat entri phantom
    if (running.kind !== expectedKind) return;
    this.closeRunning(running, state);
    this.running.delete(id);
  }

  private closeRunning(
    running: RunningActivity,
    state: ActivityCloseState,
  ): void {
    const entry = this.entries.get(running.id);
    if (!entry) return;
    if (isTerminal(entry.state)) return; // idempoten
    entry.state = state;
    entry.durationMs = Math.max(0, this.now() - running.startedAt);
    // Phase 5 — monotonic revision so late SSE consumers can dedupe
    // patches from terminal transitions. Only bump when the step was
    // already patched (revision set by `patchStep`); pure tool calls
    // keep `revision` undefined for backward compatibility.
    if (entry.revision !== undefined) entry.revision += 1;
    this.emit(entry);
  }

  private emit(entry: TurnActivity): void {
    if (!this.send) return;
    this.send("activity.upsert", { ...entry });
  }
}

/**
 * Pure helper untuk `sessionsController`: ketika sebuah text block kosong
 * dibuang dari daftar publik, `beforeIndex` harus dikurangi sebanyak
 * blok yang dibuang SEBELUM index tersebut, agar aktivitas tetap berada
 * di sebelah konten yang benar.
 *
 * `removedIndices` adalah index ORIGINAL (0-based) di array sebelum filter.
 * Mengembalikan `undefined` untuk pesan lama tanpa field `activity`
 * (menghindari backfill).
 */
export function remapActivityBeforeIndex(
  activity: ReadonlyArray<TurnActivity> | undefined,
  removedIndices: ReadonlyArray<number>,
): TurnActivity[] | undefined {
  if (!activity) return undefined;
  if (removedIndices.length === 0) return activity.map((a) => ({ ...a }));
  return activity.map((a) => {
    let remapped = a.beforeIndex;
    for (const idx of removedIndices) {
      if (idx < a.beforeIndex) remapped--;
    }
    return { ...a, beforeIndex: Math.max(0, remapped) };
  });
}
