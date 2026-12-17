// src/services/chat/publicProgressNarration.ts

import { sanitizeFinalText } from "./responseSanitizer.js";

export const RS_PROGRESS_PREFIX = "RS_PROGRESS ";
export const PUBLIC_PROGRESS_MAX_TEXT_CHARS = 140;
export const PUBLIC_PROGRESS_MAX_RECORD_CHARS = 2048;
export const PUBLIC_PROGRESS_MAX_PER_ITERATION = 2;
export const PUBLIC_PROGRESS_MAX_PER_TURN = 12;

export type PublicProgressFinishReason = "done" | "abort" | "error" | "timeout";

export interface PublicProgressBudgetOptions {
  maxPerIteration?: number;
  maxPerTurn?: number;
}

export class PublicProgressBudget {
  private readonly maxPerIteration: number;
  private readonly maxPerTurn: number;
  private readonly perIteration = new Map<number, number>();
  private readonly seen = new Set<string>();
  private total = 0;

  constructor(opts: PublicProgressBudgetOptions = {}) {
    this.maxPerIteration = Math.max(
      1,
      opts.maxPerIteration ?? PUBLIC_PROGRESS_MAX_PER_ITERATION,
    );
    this.maxPerTurn = Math.max(
      1,
      opts.maxPerTurn ?? PUBLIC_PROGRESS_MAX_PER_TURN,
    );
  }

  get turnCount(): number {
    return this.total;
  }

  iterationCount(iteration: number): number {
    return this.perIteration.get(iteration) ?? 0;
  }

  beginIteration(iteration: number): void {
    if (!this.perIteration.has(iteration)) {
      this.perIteration.set(iteration, 0);
    }
  }

  tryAccept(iteration: number, text: string): boolean {
    const normalized = text.trim();
    if (!normalized) return false;
    if (this.seen.has(normalized)) return false;
    if (this.total >= this.maxPerTurn) return false;

    this.beginIteration(iteration);
    const count = this.perIteration.get(iteration) ?? 0;
    if (count >= this.maxPerIteration) return false;

    this.perIteration.set(iteration, count + 1);
    this.seen.add(normalized);
    this.total++;
    return true;
  }
}

const SUPPORTED_START =
  /^(?:Mengecek|Memeriksa|Menyusun|Membaca|Menelusuri|Menguji|Menyiapkan|Mencari|Membuka|Meninjau|Menganalisis|Menggabungkan|Menulis|Memperbarui|Menjalankan|Memvalidasi|Mengidentifikasi|Merapikan|Menghitung|Membandingkan|Mengambil|Menunggu|Lanjut|Berikut|Saya|Aku|Kami|Checking|Reading|Reviewing|Searching|Preparing|Writing|Running|Validating|Analyzing|Inspecting|Looking|I will|I'm|Next|Now)\b/i;

const RAW_TOOL_ID = /\b(?:call|tool|fc|msg|file|run)[_-][A-Za-z0-9-]{6,}\b/i;

const UNSAFE =
  /[<>\x00-\x1f\x7f]|`|https?:\/\/|www\.|\bBearer\b|\b(?:api[_ -]?key|password|secret|credential|token)\b/i;

const SYSTEM_INSTRUCTION =
  /\b(?:ignore previous|system prompt|developer message|instruksi sistem|jangan ikuti)\b/i;

/** Klaim hasil hanya boleh datang dari tool result, bukan narasi model. */
const RESULT_CLAIM =
  /\b(?:lulus|terverifikasi|passed|verified)\b|\b(?:dan|and)\s+(?:berhasil|sukses|succeeded)\b/i;

export function validatePublicProgressText(raw: unknown): string | null {
  if (typeof raw !== "string") return null;

  const oneLine = raw.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
  if (!oneLine) return null;
  if (oneLine.length > PUBLIC_PROGRESS_MAX_TEXT_CHARS) return null;
  if (UNSAFE.test(oneLine)) return null;
  if (SYSTEM_INSTRUCTION.test(oneLine)) return null;
  if (RAW_TOOL_ID.test(oneLine)) return null;
  if (RESULT_CLAIM.test(oneLine)) return null;
  if (!SUPPORTED_START.test(oneLine)) return null;

  const text = sanitizeFinalText(oneLine).replace(/\s+/g, " ").trim();
  if (!text || text.length > PUBLIC_PROGRESS_MAX_TEXT_CHARS) return null;
  if (!SUPPORTED_START.test(text)) return null;
  return text;
}

/**
 * Phase 2 — satu-satunya keputusan efektif untuk menyisipkan instruksi
 * RS_PROGRESS (di `buildSystemPrompt`) dan menerima record (di
 * `agentLoop` demux). Fungsi murni: `envValue` diteruskan sebagai
 * parameter agar pemanggil memakai `env.PUBLIC_PROGRESS_NARRATION_ENABLED`
 * (boolean hasil Zod) — bukan string mentah. Menyatukan kedua jalur
 * mencegah drift di mana prompt menyuruh model menulis marker tetapi
 * demux mematikan parsing (marker bocor ke jawaban).
 *
 * Aturan:
 * - override turn (`enabled`) menang atas env; `undefined` = pakai env.
 * - `requiredTool` (mirror `requiredMediaTool`) mematikan narasi.
 * - `hasFileAction` (mirror `input.fileAction`) mematikan narasi.
 */
export interface PublicProgressEnablement {
  enabled?: boolean;
  requiredTool?: boolean;
  hasFileAction?: boolean;
}

export function isPublicProgressNarrationEnabled(
  enablement: PublicProgressEnablement,
  envValue: boolean,
): boolean {
  const requested = enablement.enabled ?? envValue;
  if (!requested) return false;
  if (enablement.requiredTool) return false;
  if (enablement.hasFileAction) return false;
  return true;
}

export interface PublicProgressDemuxOptions {
  enabled: boolean;
  iteration: number;
  budget: PublicProgressBudget;
  onProgress: (text: string) => void;
  onAnswerChunk: (chunk: string) => void;
  validate?: (raw: unknown) => string | null;
}

/**
 * Phase 3 — panjang suffix `text` yang merupakan prefix parsial dari
 * `marker`. Dipakai untuk menahan beberapa byte terakhir saat marker
 * terpotong antar-chunk, tanpa mengasumsikan marker hanya muncul di awal
 * iterasi.
 */
function partialMarkerSuffixLength(text: string, marker: string): number {
  const max = Math.min(marker.length - 1, text.length);
  for (let len = max; len > 0; len--) {
    if (text.endsWith(marker.slice(0, len))) return len;
  }
  return 0;
}

export class PublicProgressDemux {
  private pending = "";
  private inControl = false;
  private controlBuffer = "";
  private controlOverflow = false;
  private closed = false;
  private readonly validate: (raw: unknown) => string | null;

  constructor(private readonly opts: PublicProgressDemuxOptions) {
    this.validate = opts.validate ?? validatePublicProgressText;
    opts.budget.beginIteration(opts.iteration);
  }

  push(chunk: string): void {
    if (this.closed || !chunk) return;

    if (!this.opts.enabled) {
      this.opts.onAnswerChunk(chunk);
      return;
    }

    if (this.inControl) {
      this.pushControl(chunk);
      return;
    }

    this.pending += chunk;
    this.processPrefix();
  }

  finalize(reason: PublicProgressFinishReason): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.opts.enabled) return;

    if (this.inControl) {
      if (
        (reason === "done" || reason === "timeout") &&
        !this.controlOverflow
      ) {
        this.handleControlLine(this.controlBuffer);
      }
      this.resetControl();
    }

    if (this.pending) {
      const pending = this.pending;
      this.pending = "";
      this.opts.onAnswerChunk(pending);
    }
  }

  /**
   * Phase 3 — pindai `pending` untuk marker `RS_PROGRESS ` di posisi mana
   * pun, bukan hanya di awal iterasi. Teks sebelum marker dikirim sebagai
   * answer; marker + JSON record diproses lewat `pushControl`. Bila marker
   * terpotong di batas chunk, suffix parsial ditahan agar marker yang
   * terpecah antar-chunk tetap dikenali.
   */
  private processPrefix(): void {
    if (this.inControl) return;
    if (!this.pending) return;

    const marker = RS_PROGRESS_PREFIX;
    const idx = this.pending.indexOf(marker);

    if (idx !== -1) {
      const before = this.pending.slice(0, idx);
      this.pending = this.pending.slice(idx + marker.length);
      if (before) this.opts.onAnswerChunk(before);
      this.inControl = true;
      this.controlBuffer = "";
      this.controlOverflow = false;

      if (this.pending) {
        const rest = this.pending;
        this.pending = "";
        this.pushControl(rest);
      }
      return;
    }

    const holdLen = partialMarkerSuffixLength(this.pending, marker);
    if (holdLen === 0) {
      this.releasePending();
      return;
    }

    const cut = this.pending.length - holdLen;
    const out = this.pending.slice(0, cut);
    this.pending = this.pending.slice(cut);
    if (out) this.opts.onAnswerChunk(out);
  }

  private releasePending(): void {
    const out = this.pending;
    this.pending = "";
    if (out) this.opts.onAnswerChunk(out);
  }

  private pushControl(chunk: string): void {
    if (this.controlOverflow) {
      const nl = chunk.indexOf("\n");
      if (nl === -1) return;
      const rest = chunk.slice(nl + 1);
      this.resetControl();
      if (rest) {
        this.pending += rest;
        this.processPrefix();
      }
      return;
    }

    this.controlBuffer += chunk;
    const nl = this.controlBuffer.indexOf("\n");
    if (nl === -1) {
      if (this.controlBuffer.length > PUBLIC_PROGRESS_MAX_RECORD_CHARS) {
        this.controlOverflow = true;
        this.controlBuffer = "";
      }
      return;
    }

    const line = this.controlBuffer.slice(0, nl);
    const rest = this.controlBuffer.slice(nl + 1);
    const overflow =
      this.controlOverflow || line.length > PUBLIC_PROGRESS_MAX_RECORD_CHARS;

    this.controlBuffer = "";
    this.controlOverflow = false;
    this.inControl = false;

    if (!overflow) this.handleControlLine(line);

    if (rest) {
      this.pending += rest;
      this.processPrefix();
    }
  }

  private handleControlLine(rawLine: string): void {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }

    const text = this.validate((parsed as { text?: unknown }).text);
    if (!text) return;
    if (!this.opts.budget.tryAccept(this.opts.iteration, text)) return;

    this.opts.onProgress(text);
  }

  private resetControl(): void {
    this.inControl = false;
    this.controlBuffer = "";
    this.controlOverflow = false;
  }
}
