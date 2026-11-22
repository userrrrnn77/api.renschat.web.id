// src/services/orchestrator/comparison.ts

import type { RetrievedChunk } from "../rag/types.js";

// Applies only to explicit document comparisons with evidence in the current turn.
export function comparisonPlan(question: string, chunks: RetrievedChunk[]) {
  if (
    !/\b(bandingkan|bandingin|perbandingan|compare|comparison|contrast)\b/i.test(
      question,
    )
  )
    return null;
  if (chunks.length === 0) return null;
  const groups = new Map<string, RetrievedChunk[]>();
  for (const chunk of chunks) {
    const group = groups.get(chunk.fileId) ?? [];
    group.push(chunk);
    groups.set(chunk.fileId, group);
  }
  const sources = [...groups.values()];
  return {
    sources,
    instruction:
      sources.length === 1
        ? "Only one document was retrieved. Identify missing evidence, use other authorized attachments if available, and ask for another document only when needed. Do not invent a comparison."
        : "Compare the requested dimensions across documents. Cite evidence for each material difference using the assigned source numbers. Identify missing evidence explicitly.",
  };
}

// Reserve room across documents before admitting further ranked chunks.
export function compactEvidence(
  groups: RetrievedChunk[][],
  charBudget = 16000,
): RetrievedChunk[] {
  const selected: RetrievedChunk[] = [];
  let remaining = charBudget;
  const usable = groups.filter((group) => group.length > 0);
  for (
    let rank = 0;
    usable.some((group) => rank < group.length) && remaining > 0;
    rank++
  ) {
    const layer = usable.flatMap((group) =>
      group[rank] ? [group[rank]!] : [],
    );
    for (const [i, chunk] of layer.entries()) {
      const limit = Math.min(2400, Math.floor(remaining / (layer.length - i)));
      const text = chunk.text.slice(0, limit);
      if (!text.trim()) continue;
      selected.push({ ...chunk, text });
      remaining -= text.length;
    }
  }
  return selected;
}
