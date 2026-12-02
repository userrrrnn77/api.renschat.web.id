/**
 * Brave Search API adapter.
 *
 * Kredensial: `DEEP_SEARCH_BRAVE_API_KEY` (header `X-Subscription-Token`).
 * Endpoint: https://api.search.brave.com/res/v1/web/search
 * Biaya: paket berbayar (lihat https://brave.com/search/api/ — per
 *        pengaktifan, tier gratis 2.000 query/bulan memerlukan kartu
 *        kredit terdaftar). Default provider `none` mencegah biaya tak
 *        sengaja; aktifkan hanya setelah review biaya.
 *
 * Aktifkan dengan: DEEP_SEARCH_ENABLED=true, DEEP_SEARCH_PROVIDER=brave,
 * DEEP_SEARCH_BRAVE_API_KEY=...
 */
import { env } from "../../../config/env.js";
import type {
  SearchCandidate,
  SearchOptions,
  SearchProvider,
} from "../searchProvider.js";

interface BraveWebResult {
  title?: string;
  url?: string;
  description?: string;
}

interface BraveResponse {
  web?: { results?: BraveWebResult[] };
}

const BASE = "https://api.search.brave.com/res/v1";

export function createBraveProvider(): SearchProvider {
  return {
    name: "brave",
    async search(
      query: string,
      opts: SearchOptions,
    ): Promise<SearchCandidate[]> {
      if (opts.signal.aborted) throw new Error("ABORTED");
      const apiKey = env.DEEP_SEARCH_BRAVE_API_KEY;
      if (!apiKey) throw new Error("MISSING_API_KEY");

      const params = new URLSearchParams({
        q: query,
        count: String(Math.min(20, Math.max(1, opts.maxResults))),
      });
      if (opts.country) params.set("country", opts.country);
      if (opts.lang) params.set("search_lang", opts.lang);

      const res = await fetch(`${BASE}/web/search?${params.toString()}`, {
        method: "GET",
        headers: {
          "X-Subscription-Token": apiKey,
          Accept: "application/json",
        },
        signal: opts.signal,
      });
      if (!res.ok) throw new Error(`BRAVE_HTTP_${res.status}`);
      const body = (await res.json()) as BraveResponse;
      const results = body.web?.results ?? [];
      const out: SearchCandidate[] = [];
      for (const r of results) {
        if (!r.url || !r.title) continue;
        out.push({
          title: r.title,
          url: r.url,
          ...(r.description ? { snippet: r.description } : {}),
        });
      }
      return out;
    },
  };
}
