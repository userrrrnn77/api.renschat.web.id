// src/services/orchestrator/candidateRank.ts
//
// Phase 12 — kandidat discovery dinilai terhadap query: sumber primer,
// kecocokan tahun, overlap kata, dan sinyal tipe pertanyaan (angka).
// Skor stabil; ties mempertahankan urutan input.
import { extractNumbers, extractYears } from "./claimMatch.js";
import type { SearchCandidate } from "./searchProvider.js";

const PRIMARY_TLDS = [".gov", ".mil", ".int", ".edu"];
const PRIMARY_REGION_TLDS = [
  /\.gov\.[a-z]{2}$/,
  /\.edu\.[a-z]{2}$/,
  /\.ac\.[a-z]{2}$/,
  /\.go\.id$/,
];
const PRIMARY_HOSTS = [
  "who.int",
  "un.org",
  "worldbank.org",
  "imf.org",
  "oecd.org",
  "bps.go.id",
  "kemenkeu.go.id",
  "bi.go.id",
  "kemendag.go.id",
];
const AUTHORITATIVE_HOSTS = ["wikipedia.org", "britannica.com"];
const JOURNAL_HOSTS = [
  "nature.com",
  "science.org",
  "sciencedirect.com",
  "springer.com",
  "pubmed.ncbi.nlm.nih.gov",
  "ncbi.nlm.nih.gov",
];

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isPrimaryHost(host: string): boolean {
  if (PRIMARY_HOSTS.some((h) => host === h || host.endsWith("." + h)))
    return true;
  if (PRIMARY_TLDS.some((s) => host.endsWith(s))) return true;
  if (PRIMARY_REGION_TLDS.some((re) => re.test(host))) return true;
  return false;
}

function isAuthoritativeHost(host: string): boolean {
  return AUTHORITATIVE_HOSTS.some((h) => host === h || host.endsWith("." + h));
}

function isJournalHost(host: string): boolean {
  return JOURNAL_HOSTS.some((h) => host === h || host.endsWith("." + h));
}

function queryWords(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 4);
}

/**
 * Phase 12 — skor kandidat. Lebih tinggi lebih relevan.
 * - Sumber primer / jurnal / otoritatif: +3..5, tapi hanya bila punya
 *   setidaknya satu kata yang cocok dengan query (relevansi dulu).
 * - Tahun: +3 per tahun cocok, -0.5 per tahun yang diminta tidak cocok.
 * - Overlap kata: +0.7 per kata (>= 4 karakter).
 * - Pertanyaan berangka: +1 jika judul/snippet memuat angka non-tahun.
 */
export function scoreCandidate(c: SearchCandidate, query: string): number {
  const qLower = query.toLowerCase();
  const title = (c.title ?? "").toLowerCase();
  const snippet = (c.snippet ?? "").toLowerCase();
  const haystack = `${title} ${snippet}`;
  const host = hostOf(c.url);

  const words = queryWords(query);
  let wordMatches = 0;
  for (const w of words) if (haystack.includes(w)) wordMatches += 1;
  const relevant = wordMatches > 0;

  let score = 0;
  if (relevant && host) {
    if (isPrimaryHost(host)) score += 5;
    else if (isJournalHost(host)) score += 4;
    else if (isAuthoritativeHost(host)) score += 3;
  }

  const qYears = extractYears(qLower);
  const hYears = extractYears(haystack);
  let yearMatches = 0;
  let yearMisses = 0;
  for (const y of qYears) {
    if (hYears.has(y)) yearMatches += 1;
    else yearMisses += 1;
  }
  score += yearMatches * 3;
  score -= yearMisses * 0.5;

  score += wordMatches * 0.7;

  if (/berapa|how (much|many)|jumlah|count/.test(qLower)) {
    const numbers = extractNumbers(`${title} ${snippet}`);
    for (const y of hYears) numbers.delete(y);
    if (numbers.size > 0) score += 1;
  }

  return Math.round(score * 100) / 100;
}

/**
 * Phase 12 — score + sort (stabil). Ties mempertahankan urutan input,
 * sehingga provider yang sudah mengembalikan hasil berurut tetap stabil.
 */
export function scoreAndSort(
  candidates: SearchCandidate[],
  query: string,
): SearchCandidate[] {
  const scored = candidates.map((c) => ({
    ...c,
    score: scoreCandidate(c, query),
  }));
  // Array.prototype.sort stabil di Bun/V8 (ES2019).
  return scored.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
}
