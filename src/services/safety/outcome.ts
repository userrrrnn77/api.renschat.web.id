// src/services/safety/outcome.ts
//
// Phase 2 — peta tunggal dari SafetyResult ke outcome turn yang terpisah
// antara penolakan konten (UNSAFE), kegagalan verifikasi teknis
// (SAFETY_TIMEOUT/AMBIGUOUS/ERROR), dan pelanggaran batas input
// (SAFETY_INPUT_TOO_LONG). Murni, tanpa I/O, dan tidak memuat prompt.

import type { Block } from "../blocks/schemas.js";
import type { SafetyResult } from "./guard.js";

export type SafetyOutcomeKind =
  | "proceed"
  | "refusal"
  | "verification_unavailable"
  | "input_too_long";

/**
 * Block yang selalu dipublikasikan outcome safety adalah text block.
 * Menyempitkan union di sini membuat pemanggil bisa membaca `.markdown`
 * tanpa `any` setelah guard truthy.
 */
export type SafetyOutcomeBlock = Extract<Block, { type: "text" }>;

export interface SafetyOutcome {
  kind: SafetyOutcomeKind;
  /** Block yang akan dipublikasikan saat kind !== "proceed". */
  block?: SafetyOutcomeBlock;
  /** Status akhir pesan yang disimpan. */
  status?: "done" | "error";
  /** `errorCode` yang dikirim via SSE `error` dan disimpan. */
  errorCode?: string;
}

const REFUSAL_MARKDOWN =
  "Maaf, aku tidak bisa membantu dengan permintaan itu. Silakan ajukan pertanyaan lain.";

// Jujur soal kegagalan teknis; tidak menyebut konten user melanggar kebijakan.
const VERIFICATION_UNAVAILABLE_MARKDOWN =
  "Verifikasi keamanan sementara tidak dapat diselesaikan. Permintaan tidak diproses; coba kirim ulang dalam beberapa saat.";

const INPUT_TOO_LONG_MARKDOWN =
  "Pesan terlalu panjang untuk diperiksa keamanannya pada giliran ini. Coba pecah menjadi bagian yang lebih kecil lalu kirim ulang.";

export function interpretSafetyOutcome(result: SafetyResult): SafetyOutcome {
  if (result.safe) return { kind: "proceed" };
  switch (result.reasonCode) {
    case "SAFE":
    case "SAFETY_DISABLED":
      return { kind: "proceed" };
    case "UNSAFE": {
      const block: SafetyOutcomeBlock = {
        type: "text",
        markdown: REFUSAL_MARKDOWN,
      };
      return { kind: "refusal", status: "done", block };
    }
    case "SAFETY_INPUT_TOO_LONG": {
      const block: SafetyOutcomeBlock = {
        type: "text",
        markdown: INPUT_TOO_LONG_MARKDOWN,
      };
      return {
        kind: "input_too_long",
        status: "error",
        errorCode: "SAFETY_INPUT_TOO_LONG",
        block,
      };
    }
    case "SAFETY_TIMEOUT":
    case "SAFETY_AMBIGUOUS":
    case "SAFETY_ERROR": {
      const block: SafetyOutcomeBlock = {
        type: "text",
        markdown: VERIFICATION_UNAVAILABLE_MARKDOWN,
      };
      return {
        kind: "verification_unavailable",
        status: "error",
        errorCode: result.reasonCode,
        block,
      };
    }
    default: {
      // Unknown reason code: fail-closed dengan pesan teknis yang jujur.
      const block: SafetyOutcomeBlock = {
        type: "text",
        markdown: VERIFICATION_UNAVAILABLE_MARKDOWN,
      };
      return {
        kind: "verification_unavailable",
        status: "error",
        errorCode: "SAFETY_ERROR",
        block,
      };
    }
  }
}
