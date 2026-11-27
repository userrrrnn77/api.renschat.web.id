const STOP = new Set([
  "yang",
  "dan",
  "dari",
  "untuk",
  "dengan",
  "pada",
  "itu",
  "ini",
  "apa",
  "bagaimana",
  "jika",
  "the",
  "and",
  "for",
  "are",
  "was",
  "with",
]);

export function tokenize(s: string): string[] {
  const tokens = s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 3 && !STOP.has(t));
  return [...new Set(tokens)];
}

export function rankChunks(
  query: string,
  chunks: Array<{ id: string; text: string }>,
): string[] {
  const q = tokenize(query);
  return chunks
    .map((chunk) => {
      const set = new Set(tokenize(chunk.text));
      const score = q.reduce((n, t) => n + (set.has(t) ? 1 : 0), 0);
      return { id: chunk.id, score };
    })
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    })
    .map((x) => x.id);
}

export function recallAtK(
  ranked: string[],
  relevant: string[],
  k: number,
): number {
  if (relevant.length === 0) return 1;
  const top = new Set(ranked.slice(0, k));
  const hit = relevant.filter((id) => top.has(id)).length;
  return hit / relevant.length;
}
