// backend/src/services/feedback/taskCategory.ts
import type { Block } from "../blocks/schemas.js";

/**
 * Phase 4 — kategori tugas. Snapshot saat feedback ditulis agar agregat
 * stabil walau heuristik berubah di masa depan. Sumber prioritas:
 * 1) `routingReason` (bila nanti coordinator menyimpannya di Message),
 * 2) blok yang dihasilkan (fallback deterministik, bukan kebenaran),
 * 3) "unknown".
 *
 * Fungsi murni — tidak menyentuh model. Test di phase4.offline.
 */
export type TaskCategory =
  | "coding"
  | "data"
  | "file"
  | "image"
  | "video"
  | "text"
  | "unknown";

export function deriveTaskCategoryFromBlocks(
  blocks: Block[] | undefined,
): TaskCategory {
  if (!blocks || blocks.length === 0) return "unknown";
  let sawText = false;
  for (const b of blocks) {
    if (b.type === "code") return "coding";
    if (b.type === "table" || b.type === "chart") return "data";
    if (b.type === "file") return "file";
    if (b.type === "image") return "image";
    if (b.type === "video") return "video";
    if (b.type === "text") sawText = true;
  }
  return sawText ? "text" : "unknown";
}

export function normalizeTaskCategory(value: string | undefined): TaskCategory {
  if (!value) return "unknown";
  if (
    value === "coding" ||
    value === "data" ||
    value === "file" ||
    value === "image" ||
    value === "video" ||
    value === "text"
  ) {
    return value;
  }
  return "unknown";
}
