import { logger } from "../../config/logger.js";
import { env } from "../../config/env.js";

/** Candidate returned by a search provider. */
export interface SearchCandidate {
  title: string;
  url: string;
  snippet?: string;
  /** Phase 12 — relevance score assigned during discovery ranking. */
  score?: number;
}

export interface SearchOptions {
  maxResults: number;
  signal: AbortSignal;
  /** Optional ISO-3166 alpha-2 country code (e.g. "id"). */
  country?: string;
  /** Optional BCP-47 language tag (e.g. "id", "en"). */
  lang?: string;
}

export interface SearchProvider {
  readonly name: string;
  search(query: string, opts: SearchOptions): Promise<SearchCandidate[]>;
}

// ─── Registry ─────────────────────────────────────────────────────────────

const providers = new Map<string, SearchProvider>();

export function registerSearchProvider(provider: SearchProvider): void {
  providers.set(provider.name, provider);
}

export function getSearchProvider(name: string): SearchProvider | null {
  return providers.get(name) ?? null;
}

/**
 * Reads `DEEP_SEARCH_PROVIDER` and returns the matching registered provider,
 * or `null` when discovery should be skipped.
 *
 * Bootstraps the built-in providers lazily so importing this module never
 * pulls in optional heavy dependencies.
 */
let bootstrapped = false;
export function getSearchProviderFromEnv(): SearchProvider | null {
  if (!bootstrapped) {
    bootstrapped = true;
    // Lazy import to keep runtime cost off the hot path.
    void (async () => {
      try {
        const { fixtureProvider } =
          await import("./searchProviders/fixture.js");
        registerSearchProvider(fixtureProvider);
        if (env.DEEP_SEARCH_PROVIDER === "brave") {
          const { createBraveProvider } =
            await import("./searchProviders/brave.js");
          registerSearchProvider(createBraveProvider());
        }
      } catch (err) {
        logger.warn(
          { errName: err instanceof Error ? err.name : "unknown" },
          "search provider bootstrap failed",
        );
      }
    })();
  }
  const name = env.DEEP_SEARCH_PROVIDER;
  if (name === "none") return null;
  return providers.get(name) ?? null;
}

// ─── URL normalization & dedupe ───────────────────────────────────────────

const TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_id",
  "utm_name",
  "utm_cid",
  "utm_reader",
  "gclid",
  "gclsrc",
  "dclid",
  "fbclid",
  "msclkid",
  "twclid",
  "mc_cid",
  "mc_eid",
  "_ga",
  "_gl",
  "yclid",
  "spm",
  "scm",
  "ref",
  "ref_src",
  "ref_url",
]);

/**
 * Normalizes a URL for dedupe only. Parameters known to affect content
 * (e.g. `id`, `page`, `q`) are preserved; only well-known tracking params
 * are stripped. The order of remaining params is sorted for a stable key.
 */
export function normalizeUrlForDedupe(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return raw.trim().toLowerCase();
  }
  u.hash = "";
  const kept: Array<[string, string]> = [];
  for (const [k, v] of u.searchParams.entries()) {
    if (!TRACKING_PARAMS.has(k.toLowerCase())) kept.push([k, v]);
  }
  kept.sort(([a], [b]) => a.localeCompare(b));
  u.search = "";
  for (const [k, v] of kept) u.searchParams.append(k, v);
  u.hostname = u.hostname.toLowerCase();
  if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
    u.pathname = u.pathname.slice(0, -1);
  }
  return u.toString();
}

export interface DedupeResult {
  kept: SearchCandidate[];
  duplicates: number;
}

const CONTENT_DEDUPE_MIN_TITLE_LENGTH = 8;

function normalizeTitleForDedupe(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.toLowerCase().replace(/\s+/g, " ").trim();
  return cleaned.length >= CONTENT_DEDUPE_MIN_TITLE_LENGTH ? cleaned : null;
}

export interface DedupeOptions {
  /**
   * Phase 12 — juga dedupe berdasarkan judul ternormalisasi. Dua
   * kandidat dengan judul sama (>= 8 karakter) tetapi URL berbeda
   * dianggap duplikat konten — kasus umum untuk sindikasi berita.
   */
  contentAware?: boolean;
}

export function dedupeCandidates(
  candidates: SearchCandidate[],
  opts: DedupeOptions = {},
): DedupeResult {
  const seenUrl = new Set<string>();
  const seenContent = new Set<string>();
  const kept: SearchCandidate[] = [];
  let duplicates = 0;
  for (const c of candidates) {
    const urlKey = normalizeUrlForDedupe(c.url);
    if (seenUrl.has(urlKey)) {
      duplicates += 1;
      continue;
    }
    seenUrl.add(urlKey);
    if (opts.contentAware) {
      const titleKey = normalizeTitleForDedupe(c.title);
      if (titleKey) {
        if (seenContent.has(titleKey)) {
          duplicates += 1;
          continue;
        }
        seenContent.add(titleKey);
      }
    }
    kept.push(c);
  }
  return { kept, duplicates };
}
