// src/services/chat/blockEmitter.ts

import type { Block } from "../blocks/schemas.js";

export type SseSend = (event: string, data: unknown) => void;

/**
 * Mengelola penomoran blok lintas iterasi agent loop.
 * Satu turn = satu urutan blok monoton.
 *
 * Index parser (`FenceParser`) dan emitter sengaja DIPISAH:
 * parser reset tiap iterasi (index mulai 0), emitter counter monoton
 * sepanjang turn. Karena hanya satu blok aktif pada satu waktu,
 * emitter cukup track `currentIndex` dan abaikan index dari parser.
 */
export class BlockEmitter {
  private nextIndex = 0;
  private currentIndex: number | null = null;
  private accum: Block[] = [];

  constructor(private readonly send: SseSend) {}

  start(block: Block): number {
    const idx = this.nextIndex++;
    this.currentIndex = idx;
    this.send("block.start", { index: idx, block });
    return idx;
  }

  delta(_parserIndex: number, delta: string): void {
    if (this.currentIndex === null) return;
    this.send("block.delta", { index: this.currentIndex, delta });
  }

  end(_parserIndex: number, block: Block): void {
    if (this.currentIndex === null) return;
    this.send("block.end", { index: this.currentIndex, block });
    this.accum.push(block);
    this.currentIndex = null;
  }

  /**
   * Phase 5 — identitas file = `fileId` + `version`.
   *
   * Alasan:
   * - Versi baru (v2) dari file yang sudah muncul di turn yang sama harus
   *   tetap tampil — bukan dianggap duplikat v1.
   * - Duplicate `create_file` / `present_files` untuk versi yang sama
   *   tetap dedupe (satu kartu per versi per turn).
   * - Dedupe scoped per emitter (per jawaban). Turn berikutnya membuat
   *   BlockEmitter baru sehingga permintaan eksplisit bisa menampilkan
   *   file lagi.
   */
  emitAtomic(block: Block): void {
    if (block.type === "file") {
      const alreadyVisible = this.accum.some(
        (existing) =>
          existing.type === "file" &&
          existing.fileId === block.fileId &&
          existing.version === block.version,
      );

      if (alreadyVisible) return;
    }

    const idx = this.start(block);
    this.end(idx, block);
  }

  get blocks(): Block[] {
    return this.accum;
  }

  /**
   * Phase 1 — jumlah blok publik yang sudah DIMULAI (termasuk atomic yang
   * belum/tidak akan end). `blocks.length` hanya menghitung blok yang sudah
   * end, sehingga tidak cocok untuk `beforeIndex` activity.
   */
  get startedCount(): number {
    return this.nextIndex;
  }
}
