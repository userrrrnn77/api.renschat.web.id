import type { GenerationPlan } from "../../../src/services/generation/plan.js";
import type { HarnessInput } from "../../../src/services/harness/harness.js";

export type ModelTier = "main" | "fast";

export interface RoutingExpectation {
  complexity: "simple" | "standard" | "complex";
  model: ModelTier;
  reasoning: "off" | "low" | "medium" | "high";
  maxTokens?: number;
}

export type RoutingCategory =
  | "id-chat"
  | "coding"
  | "office"
  | "media"
  | "attachment"
  | "follow-up"
  | "boundary";

export interface RoutingCase {
  id: string;
  category: RoutingCategory;
  text: string;
  attachmentCount?: number;
  fileCount?: number;
  historyLen?: number;
  hasRetrieval?: boolean;
  generation?: "image" | "video-python";
  expect: RoutingExpectation;
}

export const SIMPLE: RoutingExpectation = {
  complexity: "simple",
  model: "fast",
  reasoning: "off",
};
export const STANDARD: RoutingExpectation = {
  complexity: "standard",
  model: "main",
  reasoning: "medium",
};
export const COMPLEX: RoutingExpectation = {
  complexity: "complex",
  model: "main",
  reasoning: "high",
};

type Extra = Partial<
  Pick<
    RoutingCase,
    | "attachmentCount"
    | "fileCount"
    | "historyLen"
    | "hasRetrieval"
    | "generation"
  >
>;

function c(
  id: string,
  category: RoutingCategory,
  text: string,
  expect: RoutingExpectation,
  extra: Extra = {},
): RoutingCase {
  return { id, category, text, expect, ...extra };
}

export function buildRoutingCases(): RoutingCase[] {
  return [
    c("id-greet-halo", "id-chat", "halo bre", SIMPLE),
    c("id-thanks", "id-chat", "makasih ya", SIMPLE),
    c("id-greet-pagi", "id-chat", "selamat pagi", SIMPLE),
    c("id-kabar", "id-chat", "apa kabar?", SIMPLE),
    c(
      "id-recipe",
      "id-chat",
      "gimana cara bikin nasi goreng yang enak?",
      SIMPLE,
    ),
    c("en-capital", "id-chat", "what is the capital of France?", SIMPLE),
    c(
      "id-film-long",
      "id-chat",
      "kasih rekomendasi film komedi indonesia yang bagus buat nonton bareng keluarga akhir pekan ini",
      STANDARD,
    ),
    c("id-calc-short", "id-chat", "berapa 12*7", SIMPLE),
    c(
      "id-calc-long",
      "id-chat",
      "tolong hitung total belanja kemarin: 12000+35000+8000 lalu bagi untuk 3 orang dengan adil ya",
      COMPLEX,
    ),
    c("id-long-text", "id-chat", "belajar ".repeat(80), COMPLEX),

    c(
      "code-js-explain",
      "coding",
      "jelaskan perbedaan let dan const di JavaScript",
      STANDARD,
    ),
    c(
      "code-error",
      "coding",
      "kenapa error TypeError undefined di fungsi ini",
      COMPLEX,
    ),
    c(
      "code-debounce",
      "coding",
      "bikin fungsi debounce di TypeScript",
      STANDARD,
    ),
    c("code-endpoint", "coding", "bikin endpoint express buat login", STANDARD),
    c("code-debug", "coding", "debug fungsi ini", COMPLEX),
    c("code-optimasi", "coding", "optimasi query mongodb", COMPLEX),
    c("code-fence", "coding", "```ts\nconst a = 1\n```", COMPLEX),
    c(
      "arch-rancang",
      "coding",
      "rancang arsitektur microservice untuk toko online",
      COMPLEX,
    ),
    c(
      "strategi-cache",
      "coding",
      "tolong jelaskan strategi caching redis",
      COMPLEX,
    ),

    c(
      "office-laporan",
      "office",
      "buatkan laporan penjualan bulan ini",
      STANDARD,
    ),
    c(
      "office-rekonsiliasi",
      "office",
      "rekonsiliasi saldo kas dengan mutasi bank",
      COMPLEX,
    ),
    c("office-define-arus-kas", "office", "apa itu arus kas?", SIMPLE),
    c(
      "office-bandingkan",
      "office",
      "bandingkan anggaran bulan ini dengan realisasi",
      COMPLEX,
    ),
    c("office-notulen", "office", "rangkum notulen rapat kemarin", STANDARD),
    c(
      "office-invoice",
      "office",
      "bre buatin invoice untuk klien dong",
      STANDARD,
    ),
    c("office-en-minutes", "office", "summarize the meeting minutes", STANDARD),
    c("office-forecast", "office", "forecast revenue next quarter", COMPLEX),
    c("office-selisih", "office", "cari penyebab selisih saldo", COMPLEX),
    c(
      "office-define-plus-action",
      "office",
      "apa itu omzet dan buatkan contohnya",
      STANDARD,
    ),
    c(
      "office-email-tagihan",
      "office",
      "tolong buatkan email penagihan tagihan",
      STANDARD,
    ),
    c("office-hitung-omzet", "office", "hitung omzet bulan ini", STANDARD),
    c("office-define-saldo", "office", "apa arti saldo?", SIMPLE),
    c("office-define-en-budget", "office", "please what is budget", SIMPLE),

    c("media-gambar", "media", "buatkan gambar kucing lucu", STANDARD),
    c("media-image-en", "media", "generate image of a sunset", STANDARD),
    c("media-foto", "media", "bikinin foto profil", STANDARD),
    c("media-mode-image", "media", "halo", STANDARD, { generation: "image" }),
    c(
      "media-office-wins",
      "media",
      "buatkan laporan penjualan beserta gambar grafik",
      STANDARD,
    ),
    c(
      "media-video-python",
      "media",
      "animasi bola memantul",
      { ...STANDARD, maxTokens: 12_096 },
      { generation: "video-python" },
    ),
    c("media-mode-image-attachment", "media", "ubah jadi anime", STANDARD, {
      generation: "image",
      attachmentCount: 1,
    }),
    c("media-file-irrelevant", "media", "buatkan gambar kucing", STANDARD, {
      fileCount: 1,
    }),

    c("att-count", "attachment", "tolong cek ini", COMPLEX, {
      attachmentCount: 1,
    }),
    c("att-retrieval", "attachment", "apa isi kontraknya?", COMPLEX, {
      hasRetrieval: true,
    }),
    c("att-file-pdf", "attachment", "ringkas pdf tadi", COMPLEX, {
      fileCount: 1,
    }),
    c("att-file-no-ref", "attachment", "halo", SIMPLE, { fileCount: 1 }),

    c("fu-lanjut", "follow-up", "lanjut", SIMPLE, { historyLen: 4 }),
    c("fu-kenapa", "follow-up", "kenapa?", SIMPLE, { historyLen: 4 }),
    c("fu-kedua", "follow-up", "terus yang kedua?", SIMPLE, { historyLen: 4 }),
    c("fu-maksudnya", "follow-up", "maksudnya apa?", SIMPLE, {
      historyLen: 4,
    }),
    c("fu-file-tadi", "follow-up", "yang tadi gimana?", COMPLEX, {
      historyLen: 4,
      fileCount: 1,
    }),
    c(
      "fu-analisis-ulang",
      "follow-up",
      "oke lanjut, tapi tolong analisis ulang bagian kedua tadi",
      COMPLEX,
      { historyLen: 6 },
    ),

    c("boundary-80", "boundary", "x".repeat(80), SIMPLE),
    c("boundary-81", "boundary", "x".repeat(81), STANDARD),
    c("boundary-600", "boundary", "x".repeat(600), STANDARD),
    c("boundary-601", "boundary", "x".repeat(601), COMPLEX),
  ];
}

export function applySabotage(cases: RoutingCase[]): RoutingCase[] {
  if (process.env.EVAL_SABOTAGE !== "1") return cases;
  const [first, ...rest] = cases;
  return [{ ...first, expect: { ...COMPLEX } }, ...rest];
}

function plan(kind: "image" | "video-python"): GenerationPlan {
  if (kind === "image") {
    return {
      mode: "image",
      imageModel: "flux2-klein",
      videoAspect: "16:9",
      videoEngine: "auto",
      allowedMediaTools: new Set(["generate_image"]),
      referenceImageIds: [],
    };
  }
  return {
    mode: "video",
    imageModel: "flux2-klein",
    videoAspect: "16:9",
    videoEngine: "python",
    allowedMediaTools: new Set(["generate_video_python"]),
    referenceImageIds: [],
  };
}

export function toHarnessInput(rc: RoutingCase): HarnessInput {
  return {
    text: rc.text,
    attachmentCount: rc.attachmentCount ?? 0,
    fileCount: rc.fileCount ?? 0,
    historyLen: rc.historyLen ?? 0,
    hasRetrieval: rc.hasRetrieval ?? false,
    ...(rc.generation !== undefined ? { generation: plan(rc.generation) } : {}),
  };
}

export const MAX_TOKENS_STANDARD = 4096;
export const MAX_TOKENS_COMPLEX = 24_576;

export function expectedMaxTokens(rc: RoutingCase): number {
  return (
    rc.expect.maxTokens ??
    (rc.expect.complexity === "complex"
      ? MAX_TOKENS_COMPLEX
      : MAX_TOKENS_STANDARD)
  );
}
