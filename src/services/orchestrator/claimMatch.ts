// src/services/orchestrator/claimMatch.ts
//
// Phase 12 — claim-aware matching. Menggantikan `tokenOverlap` polos
// dengan urutan pemeriksaan: tahun → angka → satuan → negasi → kata.
// Tujuan: klaim dengan angka/tahun/satuan/negasi yang berbeda tidak
// lolos hanya karena kata lain kebetulan sama.
const NEGATION_RE = /\b(?:tidak|bukan|belum|tanpa|tak|no|not|never|none)\b/i;

const UNITS = [
  "unit",
  "units",
  "buah",
  "pcs",
  "piece",
  "pieces",
  "ribu",
  "thousand",
  "juta",
  "million",
  "miliar",
  "billion",
  "triliun",
  "trillion",
  "persen",
  "percent",
  "%",
  "pct",
  "kg",
  "kilogram",
  "gram",
  "ton",
  "tonnes",
  "tonne",
  "km",
  "kilometer",
  "kilometre",
  "meter",
  "metre",
  "cm",
  "liter",
  "litre",
  "ml",
  "orang",
  "people",
  "person",
  "persons",
  "rupiah",
  "idr",
  "dollar",
  "dollars",
  "usd",
  "euro",
  "eur",
];

const STOPWORDS = new Set([
  "yang",
  "dan",
  "dari",
  "dengan",
  "untuk",
  "pada",
  "dalam",
  "akan",
  "the",
  "for",
  "and",
  "with",
  "from",
  "this",
  "that",
  "these",
  "those",
  "ini",
  "itu",
  "adalah",
  "merupakan",
  "telah",
  "sudah",
  "sedang",
  "of",
  "to",
  "in",
  "on",
  "at",
  "by",
  "be",
  "been",
  "being",
  "is",
  "are",
  "was",
  "were",
  "have",
  "has",
  "had",
  "do",
  "does",
  "did",
  "will",
  "would",
  "could",
  "should",
  "may",
  "might",
  "must",
  "can",
]);

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function hasNegation(text: string): boolean {
  return NEGATION_RE.test(text);
}

function normalizeNumber(raw: string): string {
  const lastComma = raw.lastIndexOf(",");
  const lastDot = raw.lastIndexOf(".");
  if (lastComma === -1 && lastDot === -1) return raw;
  if (lastDot === -1) {
    const parts = raw.split(",");
    if (parts.slice(1).every((p) => p.length === 3)) return parts.join("");
    return parts.slice(0, -1).join("") + "." + parts[parts.length - 1];
  }
  if (lastComma === -1) {
    const parts = raw.split(".");
    if (parts.slice(1).every((p) => p.length === 3)) return parts.join("");
    return parts.slice(0, -1).join("") + "." + parts[parts.length - 1];
  }
  if (lastComma > lastDot) {
    return raw.replace(/\./g, "").replace(",", ".");
  }
  return raw.replace(/,/g, "");
}

export function extractNumbers(text: string): Set<string> {
  const out = new Set<string>();
  const re = /\b\d{1,3}(?:[.,]\d{3})+(?:[.,]\d+)?\b|\b\d+[.,]\d+\b|\b\d+\b/g;
  for (const m of text.matchAll(re)) {
    out.add(normalizeNumber(m[0]));
  }
  return out;
}

export function extractYears(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b(1[89]\d{2}|20\d{2}|21\d{2})\b/g)) {
    out.add(m[1]);
  }
  return out;
}

export function extractUnits(text: string): Set<string> {
  const out = new Set<string>();
  const lower = text.toLowerCase();
  for (const u of UNITS) {
    const re = new RegExp(
      `(?:^|[^\\p{L}\\p{N}])${escapeRegex(u)}(?![\\p{L}\\p{N}])`,
      "iu",
    );
    if (re.test(lower)) out.add(u);
  }
  return out;
}

function extractWordTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 4 && !STOPWORDS.has(t));
}

export interface ClaimAnalysis {
  words: string[];
  numbers: Set<string>;
  years: Set<string>;
  units: Set<string>;
  hasNegation: boolean;
}

export function analyzeClaim(claim: string): ClaimAnalysis {
  const words = extractWordTokens(claim);
  const years = extractYears(claim);
  const numbers = extractNumbers(claim);
  for (const y of years) numbers.delete(y);
  const units = extractUnits(claim);
  return { words, numbers, years, units, hasNegation: hasNegation(claim) };
}

export type MatchReason =
  | "number_mismatch"
  | "year_mismatch"
  | "unit_mismatch"
  | "negation_mismatch"
  | "low_overlap"
  | "match";

export interface MatchResult {
  supported: boolean;
  reason: MatchReason;
  matchedWords: number;
  requiredWords: number;
}

/**
 * Apakah `passage` mendukung `claim`. Reject saat:
 *  - `year_mismatch`: klaim punya tahun Y, passage tidak punya Y.
 *  - `number_mismatch`: klaim punya angka N, passage tidak punya N.
 *  - `unit_mismatch`: klaim punya satuan U, passage punya satuan lain
 *    tetapi tidak satupun satuan klaim.
 *  - `negation_mismatch`: satu teks memakai negasi, satunya tidak.
 *  - `low_overlap`: kurang dari separuh kata klaim muncul di passage.
 */
export function passageSupportsClaim(
  claim: string,
  passage: string,
): MatchResult {
  const ca = analyzeClaim(claim);
  const pLower = passage.toLowerCase();
  const pYears = extractYears(passage);
  const pNumbers = extractNumbers(passage);
  for (const y of pYears) pNumbers.delete(y);
  const pUnits = extractUnits(passage);
  const pHasNegation = hasNegation(passage);

  if (ca.years.size > 0) {
    for (const y of ca.years) {
      if (!pYears.has(y)) {
        return {
          supported: false,
          reason: "year_mismatch",
          matchedWords: 0,
          requiredWords: ca.words.length,
        };
      }
    }
  }

  if (ca.numbers.size > 0) {
    for (const n of ca.numbers) {
      if (!pNumbers.has(n)) {
        return {
          supported: false,
          reason: "number_mismatch",
          matchedWords: 0,
          requiredWords: ca.words.length,
        };
      }
    }
  }

  if (ca.units.size > 0 && pUnits.size > 0) {
    let found = false;
    for (const u of ca.units) {
      if (pUnits.has(u)) {
        found = true;
        break;
      }
    }
    if (!found) {
      return {
        supported: false,
        reason: "unit_mismatch",
        matchedWords: 0,
        requiredWords: ca.words.length,
      };
    }
  }

  if (ca.hasNegation !== pHasNegation) {
    return {
      supported: false,
      reason: "negation_mismatch",
      matchedWords: 0,
      requiredWords: ca.words.length,
    };
  }

  if (ca.words.length === 0) {
    return {
      supported: true,
      reason: "match",
      matchedWords: 0,
      requiredWords: 0,
    };
  }

  const matched = ca.words.filter((w) => pLower.includes(w)).length;
  const required = Math.max(1, Math.ceil(ca.words.length / 2));
  if (matched < required) {
    return {
      supported: false,
      reason: "low_overlap",
      matchedWords: matched,
      requiredWords: required,
    };
  }
  return {
    supported: true,
    reason: "match",
    matchedWords: matched,
    requiredWords: required,
  };
}
