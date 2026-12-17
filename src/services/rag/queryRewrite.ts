// backend/src/services/rag/queryRewrite.ts
//
// Phase 5 — resolusi rujukan follow-up pendek. Fungsi murni dipisah dari
// resolver DB agar bisa diuji offline.
//
// Fase 4 — BATASAN EKSPLISIT (didokumentasikan, bukan bug):
//
// 1. Yang DIKENALI hanya:
//    • ordinal eksplisit: "yang pertama/kedua/ketiga", "first/second/
//      third", "versi pertama/kedua/ketiga";
//    • deictic pendek: "yang ini/tadi/itu", "this one/that one"
//      (diperlakukan sebagai item terakhir).
//    • Syarat: panjang query <= 40 char, ada riwayat user dengan >= 2
//      attachment valid.
//
// 2. Yang TIDAK DIKENALI (jatuh ke query asli):
//    • rujukan atribut: "yang tadi tentang auth", "file yang menyebut
//      config", "yang lebih panjang", "yang isinya JSON";
//    • rujukan generik: "yang saya upload tadi", "file terakhir";
//    • rujukan lintas turn ke nama file yang sudah disebut di teks
//      assistant (resolver hanya melihat `attachmentIds`, bukan teks);
//    • query panjang (> 40 char) yang secara semantik masih ordinal.
//
// 3. Bila butuh cakupan lebih luas (mis. "file tentang X"), solusinya
//    adalah LLM-based rewrite — di luar scope fase 4 karena perlu
//    evaluasi biaya/latensi/akurasi offline sebelum dinyalakan.
//    Sampai itu terbukti, batasan di atas berlaku.
import { Types } from "mongoose";
import { FileDocModel } from "../../models/FileDoc.js";
import { logger } from "../../config/logger.js";

export type FollowUpOrdinal = "first" | "second" | "third" | "last";

/**
 * Deteksi pola ordinal pada follow-up pendek. Case-insensitive.
 * Return null bila bukan rujukan ordinal.
 */
export function detectFollowUpOrdinal(
  question: string,
): FollowUpOrdinal | null {
  const trimmed = question.trim().toLowerCase();
  if (!trimmed || trimmed.length > 40) return null;

  // Ordinal eksplisit
  if (/\b(?:yang\s+pertama|first\b|versi\s+pertama)\b/.test(trimmed)) {
    return "first";
  }
  if (/\b(?:yang\s+kedua|second\b|versi\s+kedua)\b/.test(trimmed)) {
    return "second";
  }
  if (/\b(?:yang\s+ketiga|third\b|versi\s+ketiga)\b/.test(trimmed)) {
    return "third";
  }
  // Deictic tanpa ordinal eksplisit → item terakhir
  if (
    /\b(?:yang\s+ini|yang\s+tadi|yang\s+itu|that\s+one|this\s+one)\b/.test(
      trimmed,
    )
  ) {
    return "last";
  }
  return null;
}

export interface RewriteResult {
  /** Query yang sudah diperluas, dipakai untuk identifier extraction. */
  question: string;
  /** Nama file target yang berhasil di-resolve (jika ada). */
  resolvedTarget?: string;
  /** Alasan rewrite; berguna untuk log. */
  reason: "ordinal_attachment" | "none";
}

/**
 * Phase 5 — resolve "yang kedua" dkk ke nama file dari lampiran user
 * sebelumnya. Melakukan SATU lookup `FileDocModel.findById` (select name
 * saja) hanya ketika ordinal terdeteksi DAN riwayat memuat user message
 * dengan ≥2 lampiran. Tidak memanggil LLM.
 *
 * Batas: bila user merujuk sesuatu yang bukan lampiran (mis. "yang
 * kedua" dari daftar teks), resolver mengembalikan null dan retriever
 * berjalan seperti semula.
 */
export async function resolveFollowUp(
  question: string,
  history:
    | Array<{
        role: "user" | "assistant";
        text: string;
        attachmentIds?: string[];
      }>
    | undefined,
): Promise<RewriteResult> {
  if (!history || history.length === 0) {
    return { question, reason: "none" };
  }

  const ordinal = detectFollowUpOrdinal(question);
  if (!ordinal) return { question, reason: "none" };

  // Cari user message terakhir yang punya ≥2 lampiran valid.
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.role !== "user") continue;
    const rawIds = Array.isArray(msg.attachmentIds) ? msg.attachmentIds : [];
    const ids = rawIds.filter((id) => Types.ObjectId.isValid(id));
    if (ids.length < 2) continue;

    const index =
      ordinal === "first"
        ? 0
        : ordinal === "second"
          ? 1
          : ordinal === "third"
            ? 2
            : ids.length - 1;
    if (index < 0 || index >= ids.length) continue;
    const fileId = ids[index];

    try {
      const doc = await FileDocModel.findById(fileId)
        .select({ name: 1 })
        .lean();
      const name = doc?.name;
      if (!name) continue;
      return {
        // Query diperluas; identifier channel akan match nama file
        // meskipun `question` asli tidak menyebutnya.
        question: `${name} ${question}`,
        resolvedTarget: name,
        reason: "ordinal_attachment",
      };
    } catch (err) {
      logger.debug({ err }, "resolveFollowUp file lookup failed");
      continue;
    }
  }

  return { question, reason: "none" };
}
