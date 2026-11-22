// src/services/chat/userMemory.ts

export type SavedNote = {
  topic: string;
  text: string;
  expiresAt?: Date | null;
};
function terms(text: string) {
  return new Set(
    text
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}]{2,}/gu) ?? [],
  );
}
export function selectNotes(
  notes: readonly SavedNote[],
  query: string,
  now = Date.now(),
) {
  const words = terms(query);
  return notes
    .filter((n) => !n.expiresAt || n.expiresAt.getTime() > now)
    .map((note) => ({
      note,
      score: [...terms(note.topic)].filter((w) => words.has(w)).length,
    }))
    .filter((x) => x.score > 0)
    .sort(
      (a, b) => b.score - a.score || a.note.topic.localeCompare(b.note.topic),
    )
    .slice(0, 3)
    .map(({ note }) => ({ topic: note.topic, text: note.text }));
}
