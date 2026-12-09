// src/services/chat/turnActivityRecovery.ts

import {
  DEFAULT_ACTIVITY_CAP,
  type ActivityCloseState,
  type ActivityState,
  type TurnActivity,
} from "./turnActivity.js";

/**
 * Phase 2 — checkpoint aktivitas untuk reconnect.
 *
 * - Hanya metadata `TurnActivity` fase 1 yang disimpan.
 * - Terminal pertama menang; update `running` yang terlambat tidak boleh
 *   menghidupkan spinner yang sudah selesai.
 * - Penulisan di-chain per instance agar write lama tidak menimpa write
 *   terminal yang lebih baru.
 * - Tidak menyentuh `TurnReceipt.events`; `research.progress` dan sequence
 *   status/research tetap kompatibel.
 */

export const ACTIVITY_CHECKPOINT_CAP = DEFAULT_ACTIVITY_CAP;

const TERMINAL_STATES: ReadonlySet<ActivityState> = new Set([
  "done",
  "failed",
  "stopped",
]);

export function isTerminalActivity(state: ActivityState): boolean {
  return TERMINAL_STATES.has(state);
}

function sortAndCap(entries: TurnActivity[]): TurnActivity[] {
  return entries
    .slice()
    .sort((a, b) => a.order - b.order)
    .slice(0, ACTIVITY_CHECKPOINT_CAP)
    .map((entry) => ({ ...entry }));
}

/**
 * Merge murni satu `activity.upsert` ke snapshot yang sudah ada.
 * Dipakai untuk tes dan untuk fallback saat membaca receipt lama.
 */
export function mergeActivityUpdate(
  current: ReadonlyArray<TurnActivity> | undefined,
  update: TurnActivity,
): TurnActivity[] {
  const byId = new Map<string, TurnActivity>();
  for (const entry of current ?? []) byId.set(entry.id, { ...entry });

  const existing = byId.get(update.id);
  if (existing && isTerminalActivity(existing.state)) {
    // Terminal pertama menang. Update terminal berulang pun tidak mengubah
    // durationMs/state yang sudah tersimpan.
    return sortAndCap([...byId.values()]);
  }
  if (existing && existing.state !== "running" && update.state === "running") {
    return sortAndCap([...byId.values()]);
  }

  byId.set(update.id, { ...update });
  return sortAndCap([...byId.values()]);
}

/** Tutup semua entri `running` pada snapshot murni. */
export function closeActivitySnapshot(
  current: ReadonlyArray<TurnActivity> | undefined,
  state: ActivityCloseState,
): TurnActivity[] {
  return sortAndCap(
    (current ?? []).map((entry) =>
      entry.state === "running" ? { ...entry, state } : { ...entry },
    ),
  );
}

export interface ActivityCheckpointStore {
  save(key: string, activity: TurnActivity[]): Promise<void>;
}

export class ActivityCheckpoint {
  private readonly entries = new Map<string, TurnActivity>();
  private readonly cap: number;
  private dirty = false;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly key: string,
    private readonly store: ActivityCheckpointStore,
    cap = ACTIVITY_CHECKPOINT_CAP,
  ) {
    this.cap = Math.max(1, cap);
  }

  record(update: TurnActivity): void {
    const existing = this.entries.get(update.id);
    if (existing && isTerminalActivity(existing.state)) return;
    if (
      existing &&
      existing.state !== "running" &&
      update.state === "running"
    ) {
      return;
    }
    this.entries.set(update.id, { ...update });
    this.dirty = true;
  }

  closeAll(state: ActivityCloseState): void {
    for (const [id, entry] of this.entries) {
      if (entry.state === "running") {
        this.entries.set(id, { ...entry, state });
        this.dirty = true;
      }
    }
  }

  snapshot(): TurnActivity[] {
    return [...this.entries.values()]
      .sort((a, b) => a.order - b.order)
      .slice(0, this.cap)
      .map((entry) => ({ ...entry }));
  }

  /**
   * Koalesen: jika beberapa `record` terjadi sebelum flush dieksekusi,
   * hanya snapshot terbaru yang ditulis. Penulisan di-chain agar write
   * terminal selalu menjadi write terakhir.
   */
  flush(): Promise<void> {
    if (!this.dirty) return this.chain;

    this.dirty = false;
    const snapshot = this.snapshot();
    const previous = this.chain.catch(() => undefined);
    const write = previous.then(() => this.store.save(this.key, snapshot));

    this.chain = write.catch((err) => {
      this.dirty = true;
      throw err;
    });

    return write;
  }
}

export function createActivityCheckpoint(
  key: string,
  store: ActivityCheckpointStore,
  cap?: number,
): ActivityCheckpoint {
  return new ActivityCheckpoint(key, store, cap);
}
