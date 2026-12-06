// src/services/harness/harness.ts
import { env } from "../../config/env.js";
import type { GenerationPlan } from "../generation/plan.js";
import type { ReasoningEffort } from "../llm/provider.js";
import {
  isCorrectionIntent,
  isRecheckIntent,
} from "../chat/turnIntent.js";

/**
 * Phase 2 — kategori singkat alasan routing. Dipakai untuk log dan
 * evaluasi offline, bukan untuk keputusan model. Nilai stabil; menambah
 * nilai baru aman untuk konsumen yang memfilter by prefix.
 */
export type HarnessReason =
  | "user_deep_think"
  | "harness_disabled"
  | "attachment_present"
  | "retrieval_present"
  | "file_reference"
  | "recheck_history"
  | "diagnostic_race"
  | "media_request"
  | "office_complex"
  | "office_standard"
  | "simple_chat"
  | "coding_request"
  | "heavy_verb"
  | "long_text"
  | "multi_attachment"
  | "math_expression"
  | "default_standard";

export interface HarnessBudget {
  maxTokens: number;
  /** Token yang dialokasikan untuk proses berpikir (di luar output). */
  reasoningBudget: number;
  /** Token efektif untuk output setelah reasoning budget dikurangi. */
  outputBudget: number;
}

export interface HarnessDecision {
  complexity: "simple" | "standard" | "complex";
  model: string;
  reasoning: ReasoningEffort;
  maxTokens: number;
  /** Phase 2: kategori singkat alasan routing. */
  reason: HarnessReason;
  /** Phase 2: budget aktual (bukan hanya maxTokens gabungan). */
  budget: HarnessBudget;
}

export interface HarnessInput {
  deepThink?: boolean;
  text: string;
  attachmentCount: number;
  fileCount: number;
  historyLen: number;
  hasRetrieval: boolean;
  /** Plan generation turn ini; mode eksplisit selalu pakai MODEL_MAIN (§8.6). */
  generation?: GenerationPlan;
}

// Harus sinkron dengan `mapReasoning("nvidia", …)` di reasoningMap.ts:
// nilai inilah yang benar-benar dikirim sebagai `reasoning_budget`, dan
// `budget.outputBudget = maxTokens - REASONING_BUDGETS[effort]` adalah
// headroom jawaban yang dijamin. Sebelumnya low=4096/medium=8192 di sini
// vs 1024/4096 di reasoningMap → laporan headroom menyesatkan (over-
// reserve) meski perilaku model ikut nilai reasoningMap.
const REASONING_BUDGETS: Record<ReasoningEffort, number> = {
  off: 0,
  low: 1024,
  medium: 4096,
  high: 16384,
};

/** Headroom minimum jawaban setelah reasoning budget. */
const MIN_OUTPUT_HEADROOM = 2048;

/**
 * Pastikan `max_tokens` yang dikirim ke provider selalu menyisakan
 * `MIN_OUTPUT_HEADROOM` untuk output ketika reasoning aktif. Berlaku
 * untuk path yang memakai `env.REASONING_DEFAULT` (standard, media,
 * harness_disabled); `highEffort` punya perhitungan sendiri yang lebih
 * longgar dan tidak memakai helper ini.
 */
function withReasoningHeadroom(
  baseMaxTokens: number,
  effort: ReasoningEffort,
): number {
  if (effort === "off") return baseMaxTokens;
  return Math.max(baseMaxTokens, REASONING_BUDGETS[effort] + MIN_OUTPUT_HEADROOM);
}

function withBudget(
  base: Omit<HarnessDecision, "budget">,
): HarnessDecision {
  const reasoningBudget = REASONING_BUDGETS[base.reasoning] ?? 0;
  return {
    ...base,
    budget: {
      maxTokens: base.maxTokens,
      reasoningBudget,
      outputBudget: Math.max(0, base.maxTokens - reasoningBudget),
    },
  };
}

const OFFICE_SUBJECT =
  /\b(?:transaksi|saldo|mutasi|anggaran|biaya|omzet|laba|arus kas|penjualan|laporan|notul[ae]n|rapat|proyek|jadwal|risiko|tugas|email|surel|invoice|faktur|tagihan|kas|budget|expenses?|revenue|sales|transactions?|balances?|reports?|minutes|meetings?|projects?|tasks?|invoices?|cash flow)\b/i;

const OFFICE_ACTION =
  /\b(?:buat(?:kan|in)?|bikin(?:kan|in)?|susun(?:kan)?|tulis(?:kan)?|rangkum(?:kan)?|ringkas(?:kan)?|rekap(?:kan)?|revisi|rapikan|hitung(?:kan)?|draft|write|prepare|summari[sz]e|calculate|compile)\b/i;

const OFFICE_ANALYSIS =
  /\b(?:rekonsiliasi(?:kan)?|cocokkan|bandingkan|bandingin|proyeksikan|prioritaskan|reconcile|compare|forecast|prioriti[sz]e)\b|\b(?:cari|telusuri|jelaskan|find|explain)\s+(?:penyebab\s+)?(?:selisih|varians|variance|discrepanc(?:y|ies))\b/i;

const DEFINITION =
  /^(?:(?:bre|tolong|please)[,\s]+)*(?:apa (?:itu|arti(?:nya)?|definisi)|what is|what are|define|definition of)\b/i;

function officeComplexity(text: string): "standard" | "complex" | undefined {
  if (!OFFICE_SUBJECT.test(text)) return undefined;

  const definitionOnly =
    DEFINITION.test(text.trim()) &&
    !OFFICE_ACTION.test(text) &&
    !/[;\n]|\b(?:lalu|kemudian|then)\b/i.test(text);

  if (definitionOnly) return undefined;
  if (OFFICE_ANALYSIS.test(text)) return "complex";
  if (OFFICE_ACTION.test(text)) return "standard";

  return undefined;
}

const HEAVY_VERBS =
  /analisis|bandingkan|debug|rancang|arsitektur|buktikan|optimasi|strategi|step by step|kenapa error/i;

// Phase 2 — "kok dobel?" atau "kenapa duplikat" menandakan diagnosis
// lintas-file yang butuh reasoning tinggi, walau teks user sangat pendek
// dan tanpa lampiran. Tanpa sinyal ini, teks 1–2 kata jatuh ke simple/off.
const RACE_DIAGNOSTIC =
  /\b(?:kok|kenapa|knp|why)\s+(?:dobel|duplikat|double|duplicate|dobel\b)\b|\b(?:race\s+condition|concurrency|concurrent|double[- ]submit|idempoten(?:t)?|idempotency)\b/i;

// §8.6: pesan yang menuntut media tidak boleh jatuh ke MODEL_FAST
// (model fast lemah di tool calling).
const MEDIA_KEYWORDS =
  /\b(gambar|foto|ilustrasi|image|images|video|videos|animasi|animation|klip)\b/i;

const PY_VIDEO_EXTRA_TOKENS = 8_000;

function maxTokensWithMediaBudget(base: number, input: HarnessInput): number {
  if (input.generation?.allowedMediaTools.has("generate_video_python")) {
    return base + PY_VIDEO_EXTRA_TOKENS;
  }
  return base;
}

function highEffort(
  input: HarnessInput,
): Omit<HarnessDecision, "reason" | "budget"> {
  // reasoning="high" → 16384 thinking budget. maxTokens harus
  // mengalokasikan thinking budget yang SAMA + headroom output.
  // Sebelumnya budget diambil dari env.REASONING_DEFAULT (bisa "off"
  // atau "low") padahal reasoning-nya dipaksa "high" → mismatch.
  //
  // Phase 2: fungsi ini mengembalikan basis tanpa `reason`/`budget`.
  // Pemanggil wajib melengkapi `reason` dan membungkusnya dengan
  // `withBudget()` agar bentuknya kembali `HarnessDecision` utuh.
  const HIGH_REASONING_BUDGET = 16384;
  const HIGH_MIN_OUTPUT = 8192; // headroom untuk tool call / file panjang
  return {
    complexity: "complex",
    model: env.MODEL_MAIN,
    reasoning: "high",
    maxTokens: maxTokensWithMediaBudget(
      Math.max(env.MAX_OUTPUT_TOKENS, HIGH_MIN_OUTPUT) +
        HIGH_REASONING_BUDGET,
      input,
    ),
  };
}

export function classifyTurn(input: HarnessInput): HarnessDecision {
  if (input.deepThink) {
    return withBudget({ ...highEffort(input), reason: "user_deep_think" });
  }
  if (!env.HARNESS_ENABLED) {
    return withBudget({
      complexity: "standard",
      model: env.MODEL_MAIN,
      reasoning: env.REASONING_DEFAULT,
      maxTokens: withReasoningHeadroom(
        maxTokensWithMediaBudget(env.MAX_OUTPUT_TOKENS, input),
        env.REASONING_DEFAULT,
      ),
      reason: "harness_disabled",
    });
  }

  if ((input.generation?.mode ?? "auto") === "auto" &&
      (input.attachmentCount > 0 || input.hasRetrieval || (input.fileCount > 0 &&
        /\b(pdf|halaman|page|slide|sheet|file|lampiran|dokumen|tadi|tersebut|workbook|attachment)\b/i.test(input.text)))) {
    const reason: HarnessReason =
      input.attachmentCount > 0
        ? "attachment_present"
        : input.hasRetrieval
          ? "retrieval_present"
          : "file_reference";
    return withBudget({ ...highEffort(input), reason });
  }

  // Phase 3: "cek lagi" butuh membaca ulang bukti turn sebelumnya, walau
  // turn ini tidak membawa lampiran. Jangan jatuh ke MODEL_FAST/off.
  if (
    (input.generation?.mode ?? "auto") === "auto" &&
    input.historyLen > 0 &&
    isRecheckIntent(input.text)
  ) {
    return withBudget({ ...highEffort(input), reason: "recheck_history" });
  }

  // Phase 2: diagnosis duplikasi/race lintas file. Teks pendek dan
  // tanpa lampiran bukan alasan untuk pakai model fast + reasoning off.
  if (
    (input.generation?.mode ?? "auto") === "auto" &&
    RACE_DIAGNOSTIC.test(input.text)
  ) {
    return withBudget({ ...highEffort(input), reason: "diagnostic_race" });
  }

  // §8.6: mode generation eksplisit ATAU kata kunci media → paksa MODEL_MAIN.
  const office = officeComplexity(input.text);

  const isMediaRequest =
    (input.generation !== undefined && input.generation.mode !== "auto") ||
    (!office && MEDIA_KEYWORDS.test(input.text));

  if (isMediaRequest) {
    return withBudget({
      complexity: "standard",
      model: env.MODEL_MAIN,
      reasoning: env.REASONING_DEFAULT,
      maxTokens: withReasoningHeadroom(
        maxTokensWithMediaBudget(env.MAX_OUTPUT_TOKENS, input),
        env.REASONING_DEFAULT,
      ),
      reason: "media_request",
    });
  }

  const isCodingRequest =
    /\b(?:coding|kode|code|fungsi|function|debug(?:ging)?|refactor|stack\s?trace|typescript|javascript|tsx|jsx|react|express|mongoose|mongodb|sql|api|endpoint|middleware|regex|dockerfile|typeerror|referenceerror|syntaxerror|ts\d{4})\b/i.test(
      input.text,
    );

  const isSimple =
    !office &&
    !isCodingRequest &&
    input.text.length <= 80 &&
    !input.text.includes("```") &&
    !HEAVY_VERBS.test(input.text) &&
    input.attachmentCount === 0 &&
    !input.hasRetrieval &&
    !(input.historyLen > 0 && isCorrectionIntent(input.text));

  if (isSimple) {
    return withBudget({
      complexity: "simple",
      model: env.HARNESS_ROUTE_FAST ? env.MODEL_FAST : env.MODEL_MAIN,
      reasoning: "off",
      maxTokens: maxTokensWithMediaBudget(env.MAX_OUTPUT_TOKENS, input),
      reason: "simple_chat",
    });
  }

  // Phase 2: petakan penyebab ke kategori singkat untuk observability.
  const complexReason: HarnessReason = (() => {
    if (office === "complex") return "office_complex";
    if (HEAVY_VERBS.test(input.text)) return "heavy_verb";
    if (input.text.includes("```")) return "coding_request";
    if (input.text.length > 600) return "long_text";
    if (input.attachmentCount >= 2) return "multi_attachment";
    if (/\b\d+[\+\-\*\/\^]\d+\b/.test(input.text)) return "math_expression";
    return "default_standard";
  })();

  const isComplex =
    office === "complex" ||
    HEAVY_VERBS.test(input.text) ||
    input.text.includes("```") ||
    input.text.length > 600 ||
    input.attachmentCount >= 2 ||
    /\b\d+[\+\-\*\/\^]\d+\b/.test(input.text);

  if (isComplex) {
    return withBudget({ ...highEffort(input), reason: complexReason });
  }

  const standardReason: HarnessReason =
    office === "standard"
      ? "office_standard"
      : isCodingRequest
        ? "coding_request"
        : "default_standard";

  return withBudget({
    complexity: "standard",
    model: env.MODEL_MAIN,
    reasoning: env.REASONING_DEFAULT,
    maxTokens: withReasoningHeadroom(
      maxTokensWithMediaBudget(env.MAX_OUTPUT_TOKENS, input),
      env.REASONING_DEFAULT,
    ),
    reason: standardReason,
  });
}
