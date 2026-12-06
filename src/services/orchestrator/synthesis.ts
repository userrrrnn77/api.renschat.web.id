// src/services/orchestrator/synthesis.ts
//
// Phase 14A — perakit instruksi sintesis untuk jalur DeepDive.
// Tidak memanggil LLM, tidak menyentuh DB. Input: sub-pertanyaan + hasil
// pembacaan (dengan status) + metadata evidence publik. Output: instruksi
// yang memetakan setiap sub-pertanyaan ke evidence ID valid, menandai
// pembeda periode/satuan/angka, dan menyatakan celah bukti.
import type {
  DeepResearchEvidenceMeta,
  DeepResearchSourceResult,
} from "./deepResearch.js";
import type { PublicWebSource } from "./webSources.js";
import {
  analyzeClaim,
  extractNumbers,
  extractUnits,
  extractYears,
} from "./claimMatch.js";

const SNIPPET_CHARS = 200;
const MIN_COVERAGE = 0.5;

// Phase 14A — kata tanya tidak boleh menurunkan rasio cakupan. Kata-kata
// ini menandai bentuk pertanyaan, bukan isi yang diharapkan muncul di
// sumber. Pasangan >=4 karakter sudah disaring oleh extractWordTokens,
// jadi yang <4 char (apa, mana, how, why, who) tidak perlu didaftarkan.
const INTERROGATIVES = new Set([
  "berapa",
  "berapakah",
  "apakah",
  "bagaimana",
  "kapan",
  "kapankah",
  "kenapa",
  "mengapa",
  "siapa",
  "siapakah",
  "dimana",
  "di manakah",
  "what",
  "when",
  "where",
  "which",
  "whom",
  "whose",
]);

export type SynthesisSubQuestionStatus = "supported" | "partial" | "missing";

export interface SynthesisDistinguisher {
  kind: "period" | "unit" | "value";
  description: string;
  values: Array<{ sourceId: string; value: string }>;
}

export interface SynthesisSubQuestion {
  id: string;
  text: string;
  status: SynthesisSubQuestionStatus;
  supportingIds: string[];
  distinguishers: SynthesisDistinguisher[];
}

export interface SynthesisReadSource {
  id: string;
  title: string;
  url: string;
  snippet: string;
}

export interface SynthesisFailedSource {
  id: string;
  title: string;
  error: string;
}

export interface SynthesisPlan {
  hasReadSources: boolean;
  subQuestions: SynthesisSubQuestion[];
  readSources: SynthesisReadSource[];
  failedSources: SynthesisFailedSource[];
  instruction: string;
}

export interface SynthesisInput {
  subQuestions?: Array<{ id: string; text: string; status: string }>;
  sources: DeepResearchSourceResult[];
  evidence: DeepResearchEvidenceMeta[];
  publicWebSources: PublicWebSource[];
  query: string;
}

function coverageRatio(text: string, words: string[]): number {
  if (words.length === 0) return 0;
  const lower = text.toLowerCase();
  const hits = words.filter((w) => lower.includes(w)).length;
  return hits / words.length;
}

function buildDistinguishers(
  supportingIds: string[],
  sourcesById: Map<string, DeepResearchSourceResult>,
): SynthesisDistinguisher[] {
  if (supportingIds.length < 2) return [];

  const yearsBySource = new Map<string, Set<string>>();
  const numbersBySource = new Map<string, Set<string>>();
  const unitsBySource = new Map<string, Set<string>>();

  for (const sid of supportingIds) {
    const src = sourcesById.get(sid);
    if (!src) continue;
    const all = src.passages.map((p) => p.text).join(" ");
    const years = extractYears(all);
    const numbers = extractNumbers(all);
    for (const y of years) numbers.delete(y);
    yearsBySource.set(sid, years);
    numbersBySource.set(sid, numbers);
    unitsBySource.set(sid, extractUnits(all));
  }

  const out: SynthesisDistinguisher[] = [];

  const allYears = new Set<string>();
  for (const s of yearsBySource.values()) for (const y of s) allYears.add(y);
  if (allYears.size >= 2) {
    const values: Array<{ sourceId: string; value: string }> = [];
    for (const [sid, years] of yearsBySource) {
      for (const y of years) values.push({ sourceId: sid, value: y });
    }
    out.push({
      kind: "period",
      description:
        "Sumber-sumber menyebut tahun/periode berbeda. Sebutkan tiap periode dengan sitasinya; jangan menyatukan menjadi satu angka.",
      values,
    });
  }

  const allUnits = new Set<string>();
  for (const s of unitsBySource.values()) for (const u of s) allUnits.add(u);
  if (allUnits.size >= 2) {
    const values: Array<{ sourceId: string; value: string }> = [];
    for (const [sid, units] of unitsBySource) {
      for (const u of units) values.push({ sourceId: sid, value: u });
    }
    out.push({
      kind: "unit",
      description:
        "Sumber-sumber memakai satuan berbeda. Sebutkan satuan aslinya; konversi eksplisit bila menyamakan.",
      values,
    });
  }

  const allNumbers = new Set<string>();
  for (const s of numbersBySource.values())
    for (const n of s) allNumbers.add(n);
  if (allNumbers.size >= 2) {
    const values: Array<{ sourceId: string; value: string }> = [];
    for (const [sid, nums] of numbersBySource) {
      for (const n of nums) values.push({ sourceId: sid, value: n });
    }
    out.push({
      kind: "value",
      description:
        "Sumber-sumber melaporkan angka berbeda. Sebutkan angka per sumber dengan sitasinya; jangan merata-ratakan tanpa penjelasan.",
      values,
    });
  }

  return out;
}

function buildInstruction(plan: Omit<SynthesisPlan, "instruction">): string {
  const lines: string[] = [];

  if (!plan.hasReadSources) {
    lines.push(
      "[Sintesis DeepDive] Tidak ada sumber web yang berhasil dibaca.",
      "Jawab dengan menyatakan secara eksplisit bahwa bukti web tidak memadai untuk menyimpulkan.",
      "Jangan mengarang sitasi atau URL. Sarankan langkah verifikasi manual atau pencarian lanjutan.",
    );
    if (plan.failedSources.length > 0) {
      lines.push(
        `Sumber yang dicoba tetapi gagal dibaca: ${plan.failedSources
          .map((f) => `${f.id} (${f.error})`)
          .join(", ")}.`,
      );
    }
    return lines.join("\n");
  }

  lines.push(
    "Susun jawaban sebagai sintesis berbasis subpertanyaan:",
    "1. Ringkasan 1-2 kalimat.",
    "2. Per subpertanyaan: judul singkat, temuan 1-3 kalimat, sitasi [wN] pada setiap klaim faktual.",
    "3. Bagian 'Batas dan celah': subpertanyaan tanpa bukti, sumber gagal, dan batasan kesimpulan.",
    "",
    "Aturan sintesis:",
    "- Setiap klaim faktual WAJIB diikuti [wN] dengan N adalah ID sumber berstatus 'read'. Jangan mengarang ID atau URL mentah.",
    "- Jika dua sumber atau lebih menyebut periode, satuan, atau angka berbeda untuk metrik yang sama, tulis perbedaannya secara eksplisit dengan sitasi masing-masing. Jangan merata-ratakan atau memilih satu tanpa menyebut yang lain.",
    "- Jika subpertanyaan tidak punya sumber pendukung, tulis: 'Belum ada bukti yang memadai untuk [subpertanyaan].'",
    "- Kesimpulan tidak boleh melampaui isi sumber yang terbaca. Jangan mengklaim sudah memverifikasi di luar bukti ini.",
    "",
    "<sub_question_plan>",
    JSON.stringify(
      plan.subQuestions.map((sq) => ({
        id: sq.id,
        text: sq.text,
        status: sq.status,
        supportingIds: sq.supportingIds,
        distinguishers: sq.distinguishers,
      })),
    ),
    "</sub_question_plan>",
    "",
    "<read_sources>",
    JSON.stringify(plan.readSources),
    "</read_sources>",
  );

  if (plan.failedSources.length > 0) {
    lines.push(
      "",
      "<failed_sources>",
      JSON.stringify(plan.failedSources),
      "</failed_sources>",
    );
  }

  return lines.join("\n");
}

export function buildSynthesisPlan(input: SynthesisInput): SynthesisPlan {
  const { subQuestions, sources, evidence, publicWebSources, query } = input;
  const evidenceById = new Map(evidence.map((e) => [e.id, e]));
  const sourcesById = new Map(sources.map((s) => [s.id, s]));
  const publicById = new Map(publicWebSources.map((p) => [p.id, p]));

  const readSources: SynthesisReadSource[] = [];
  for (const src of sources) {
    if (src.status !== "ok") continue;
    const meta = evidenceById.get(src.id);
    const pub = publicById.get(src.id);
    if (!meta || !pub || pub.status !== "read") continue;
    const snippet = (src.passages[0]?.text ?? "").slice(0, SNIPPET_CHARS);
    readSources.push({
      id: src.id,
      title: meta.title,
      url: meta.finalUrl,
      snippet,
    });
  }

  const failedSources: SynthesisFailedSource[] = [];
  for (const src of sources) {
    if (src.status !== "failed") continue;
    const pub = publicById.get(src.id);
    failedSources.push({
      id: src.id,
      title: pub?.title ?? src.label,
      error: src.error ?? "failed",
    });
  }

  const subQuestionResults: SynthesisSubQuestion[] = [];

  if (subQuestions && subQuestions.length > 0) {
    for (const sq of subQuestions) {
      const analysis = analyzeClaim(sq.text);
      // Phase 14A — buang kata tanya sebelum menghitung cakupan. Tanpa
      // ini, "berapa penjualan terbaru?" hanya cocok pada "penjualan"
      // (1/3) dan ditolak meski sumber benar-benar mendukung topiknya.
      const contentWords = analysis.words.filter(
        (w) => !INTERROGATIVES.has(w),
      );
      const supportingIds: string[] = [];
      for (const src of sources) {
        if (src.status !== "ok") continue;
        const pub = publicById.get(src.id);
        if (!pub || pub.status !== "read") continue;
        const covered = src.passages.some(
          (p) => coverageRatio(p.text, contentWords) >= MIN_COVERAGE,
        );
        if (covered) supportingIds.push(src.id);
      }
      let status = sq.status as SynthesisSubQuestionStatus;
      if (supportingIds.length === 0) status = "missing";
      subQuestionResults.push({
        id: sq.id,
        text: sq.text,
        status,
        supportingIds,
        distinguishers: buildDistinguishers(supportingIds, sourcesById),
      });
    }
  } else {
    const supportingIds = readSources.map((s) => s.id);
    subQuestionResults.push({
      id: "q1",
      text: query,
      status: readSources.length > 0 ? "supported" : "missing",
      supportingIds,
      distinguishers: buildDistinguishers(supportingIds, sourcesById),
    });
  }

  const planWithoutInstruction = {
    hasReadSources: readSources.length > 0,
    subQuestions: subQuestionResults,
    readSources,
    failedSources,
  };
  return {
    ...planWithoutInstruction,
    instruction: buildInstruction(planWithoutInstruction),
  };
}
