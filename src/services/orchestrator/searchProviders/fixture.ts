import type {
  SearchCandidate,
  SearchOptions,
  SearchProvider,
} from "../searchProvider.js";

const fixtures = new Map<string, SearchCandidate[]>();

/** Registers a fixture result set for a query. Exposed for tests. */
export function registerFixture(
  query: string,
  candidates: SearchCandidate[],
): void {
  fixtures.set(query, candidates);
}

export function clearFixtures(): void {
  fixtures.clear();
}

function match(query: string): SearchCandidate[] | null {
  const exact = fixtures.get(query);
  if (exact) return exact;
  const lower = query.toLowerCase();
  for (const [q, c] of fixtures) {
    if (q.toLowerCase() === lower) return c;
  }
  return null;
}

export const fixtureProvider: SearchProvider = {
  name: "fixture",
  async search(query: string, opts: SearchOptions): Promise<SearchCandidate[]> {
    if (opts.signal.aborted) throw new Error("ABORTED");
    const hit = match(query);
    if (!hit) return [];
    return hit.slice(0, Math.max(1, opts.maxResults));
  },
};
