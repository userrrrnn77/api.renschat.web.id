// src/services/orchestrator/clarification.ts
import type { Block } from "../blocks/schemas.js";
import { detectFileAction } from "../chat/fileIntent.js";
import { detectFileTask } from "./fileTaskContinuity.js";
import {
  detectObjectAmbiguity,
  extractTextFromBlocks,
} from "./objectAmbiguity.js";

export interface ClarificationOption {
  label: string;
  value?: string;
}

export interface ClarificationQuestion {
  question: string;
  multi: boolean;
  options: ClarificationOption[];
}

export interface DetectContext {
  text: string;
  attachmentIds: string[];
  files: Array<{
    _id: unknown;
    name: string;
    status: string;
    origin: string;
    createdAt: Date;
  }>;
  history: Array<{
    role: string;
    blocks: Block[];
    attachmentIds?: string[];
  }>;
  enabled: boolean;
}

const R1_PATTERN =
  /\b(file|dokumen|lampiran|pdf|gambar|foto|attachment|document)\s+(ini|itu|tadi|tersebut|this|that)\b/i;
const R2_PATTERN =
  /^(tolong\s+)?(buat(kan)?|bikin(kan)?|generate|create|make)\s+(sebuah\s+|a\s+)?(laporan|report|dokumen|document|file|ringkasan)\s*\.?$/i;
const R3_VERB = /\b(ubah|edit|revisi|perbaiki|update|ganti)\b/i;
const R3_NOUN = /\b(file|dokumen)\b/i;

function mentionsFile(text: string, names: string[]): boolean {
  const lower = text.toLowerCase();
  return names.some((n) => n.length > 0 && lower.includes(n.toLowerCase()));
}

function topRecent<T extends { createdAt: Date }>(items: T[], n: number): T[] {
  return [...items]
    .sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    )
    .slice(0, n);
}

/**
 * Rule-based klarifikasi. Murni (tanpa I/O). Mengembalikan maksimal satu
 * pertanyaan. Semua teks pertanyaan Bahasa Indonesia.
 */
export function detectClarification(
  ctx: DetectContext,
): ClarificationQuestion | null {
   if (!ctx.enabled) return null;

  const fileTask = detectFileTask({
    text: ctx.text,
    attachmentIds: ctx.attachmentIds,
    files: ctx.files,
    history: ctx.history,
  });
  if (fileTask.kind === "clarify") return fileTask.question;

  if (ctx.text.trim().length === 0) return null;
  if (ctx.text.length > 200) return null;

  // Guard: pesan assistant terakhir berisi block choices → user sedang menjawab
  const lastAssistant = [...ctx.history]
    .reverse()
    .find((h) => h.role === "assistant");
  const lastPrompt = ctx.history.at(-1);
  if (lastPrompt === lastAssistant && lastAssistant) {
    const answer = ctx.text.trim().toLowerCase();
    const isChoice = lastAssistant.blocks.some(
      (b) =>
        b.type === "choices" &&
        b.options.some((opt) =>
          [opt.label, opt.value].some(
            (value) => value?.trim().toLowerCase() === answer,
          ),
        ),
    );
    if (isChoice) return null;
  }

  const readyFiles = ctx.files.filter((f) => f.status === "ready");

  // R1 — rujukan file ambigu
  if (
    R1_PATTERN.test(ctx.text) &&
    ctx.attachmentIds.length === 0 &&
    readyFiles.length >= 2 &&
    !mentionsFile(
      ctx.text,
      readyFiles.map((f) => f.name),
    )
  ) {
    const recent = topRecent(readyFiles, 5);
    return {
      question: "File mana yang kamu maksud?",
      multi: false,
      options: [
        ...recent.map((f) => ({ label: f.name, value: String(f._id) })),
        { label: "Semua file" },
      ],
    };
  }

  // Format PDF sudah diketahui. Tanyakan hanya isi yang belum jelas.
  if (
    ctx.attachmentIds.length === 0 &&
    detectFileAction(ctx.text) === "generate_pdf"
  ) {
    const text = ctx.text.trim();

    const isReport = /\b(?:laporan|report)\b/i.test(text);
    const quarter = /\bq[1-4]\b/i.exec(text)?.[0].toUpperCase();
    const isExample = /\b(?:dummy|contoh|simulasi|fiktif|sample)\b/i.test(text);

    const hasReportTopic =
      /\b(?:penjualan|keuangan|operasional|pemasaran|persediaan|proyek|produksi|kinerja|sales|finance|marketing|inventory)\b/i.test(
        text,
      ) || /\b(?:tentang|mengenai|untuk|about|on)\s+\S/i.test(text);

    if (isReport && !hasReportTopic) {
      const report = quarter ? `laporan ${quarter}` : "laporan";

      return {
        question: `Apa isi ${report} yang kamu mau?`,
        multi: false,
        options: isExample
          ? [
              {
                label: "Penjualan · angka simulasi",
                value: `Buat ${report} penjualan. Tandai semua angka sebagai simulasi. Jangan mengklaimnya sebagai data aktual.`,
              },
              {
                label: "Keuangan · angka simulasi",
                value: `Buat ${report} keuangan. Tandai semua angka sebagai simulasi. Jangan mengklaimnya sebagai data aktual.`,
              },
              {
                label: "Template kosong",
                value: `Buat template ${report} dengan kolom isian. Kosongkan angka, nama perusahaan, dan tahun yang belum diberikan.`,
              },
            ]
          : [
              {
                label: "Template laporan penjualan",
                value: `Buat template ${report} penjualan. Kosongkan angka dan identitas yang belum diberikan.`,
              },
              {
                label: "Template laporan keuangan",
                value: `Buat template ${report} keuangan. Kosongkan angka dan identitas yang belum diberikan.`,
              },
            ],
      };
    }

    const barePdf =
      /^(?:(?:oke|ok|nah|bre|please|tolong|coba|lu|kamu|bisa|bantu)[\s,]+)*(?:bikin(?:kan|in)?|buat(?:kan|in)?|create|generate)\s+(?:(?:aku|saya|gw|gue|kami|sebuah|satu|file|dokumen|dummy|contoh|a|an|me|sample)\s+)*pdf(?:\s+(?:dummy|bre|bro))?[\s.!?]*$/i;

    if (barePdf.test(text)) {
      return {
        question:
          "PDF-nya mau berisi apa? Pilih contoh atau tulis topik lewat Lainnya.",
        multi: false,
        options: [
          {
            label: "Template laporan",
            value:
              "Buat template laporan kosong dengan bagian tujuan, hasil, dan tindak lanjut.",
          },
          {
            label: "Checklist onboarding",
            value:
              "Buat contoh checklist onboarding umum dengan kolom tugas, penanggung jawab, dan status. Biarkan identitas kosong.",
          },
        ],
      };
    }
  }

  // R2 — permintaan dokumen tanpa format
  if (R2_PATTERN.test(ctx.text.trim())) {
    return {
      question: "Format apa yang kamu mau?",
      multi: false,
      options: [
        { label: "PDF", value: "pdf" },
        { label: "File Markdown (.md)", value: "markdown" },
        { label: "Tampilkan di chat", value: "chat" },
      ],
    };
  }

  // R3 — edit file tanpa target
  if (
    ctx.attachmentIds.length === 0 &&
    R3_VERB.test(ctx.text) &&
    R3_NOUN.test(ctx.text)
  ) {
    const generated = ctx.files.filter(
      (f) => f.origin === "generated" && f.status === "ready",
    );
    if (
      generated.length >= 2 &&
      !mentionsFile(
        ctx.text,
        generated.map((f) => f.name),
      )
    ) {
      const recent = topRecent(generated, 5);
      return {
        question: "File mana yang mau diubah?",
        multi: false,
        options: recent.map((f) => ({ label: f.name, value: String(f._id) })),
      };
    }
  }

  // R4 — research object ambiguity (pemda vs perusahaan). Only fires
  // when the topic is one whose answer differs across owners and the
  // owner is not already established in the current turn or history.
  const objectAmbiguity = detectObjectAmbiguity({
    text: ctx.text,
    history: ctx.history.map((h) => ({
      role: h.role,
      text: extractTextFromBlocks(h.blocks),
    })),
  });
  if (objectAmbiguity) return objectAmbiguity;

  return null;
}
