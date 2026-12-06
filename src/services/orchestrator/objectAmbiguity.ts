// src/services/orchestrator/objectAmbiguity.ts
//
// Phase 6E — ask once when the research object (pemda vs perusahaan)
// would change the answer and neither is established in history.
// Conservative: only fires for a small set of topics whose answers
// differ substantially across the two owners, and only for factual
// question forms.

import type { Block } from "../blocks/schemas.js";

export interface ObjectAmbiguityQuestion {
  question: string;
  multi: boolean;
  options: Array<{ label: string; value?: string }>;
}

export interface ObjectAmbiguityInput {
  text: string;
  history: Array<{ role: string; text: string }>;
}

/** Topics whose answers differ substantially for pemda vs perusahaan. */
const AMBIGUOUS_TOPIC =
  /\b(?:biaya\s+lingkungan|biaya\s+emisi|emisi\s+karbon|jejak\s+karbon|limbah\s+(?:b3|cair|padat|domestik)|amdal|perizinan\s+lingkungan|retribusi\s+(?:sampah|lingkungan)|pajak\s+(?:karbon|daerah)|csr|tanggung\s+jawab\s+sosial)\b/i;

/** Question form that warrants a factual answer. */
const QUESTION_FORM =
  /^(?:berapa|apa|bagaimana|kapan|sebutkan|jelaskan|how\s+much|what|how|when|explain|list)\b/i;

/** Signal that the owner is already established. */
const OWNER_SIGNAL =
  /\b(?:pemda|pemerintah\s+daerah|pemerintah\s+kota|pemerintah\s+kabupaten|pemkot|pemkab|kota\s+madya|perusahaan|korporat|swasta|bumn|bumd|corporate|company|municipal|local\s+government)\b/i;

/** Extract plain text from a message's blocks (text blocks only). */
export function extractTextFromBlocks(blocks: Block[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.type === "text" && b.markdown) out.push(b.markdown);
  }
  return out.join("\n");
}

export function detectObjectAmbiguity(
  input: ObjectAmbiguityInput,
): ObjectAmbiguityQuestion | null {
  const trimmed = input.text.trim();
  if (trimmed.length < 8 || trimmed.length > 400) return null;

  if (!QUESTION_FORM.test(trimmed)) return null;
  if (!AMBIGUOUS_TOPIC.test(trimmed)) return null;

  // Already resolved in the current message or in history.
  if (OWNER_SIGNAL.test(trimmed)) return null;
  const historyText = input.history.map((h) => h.text).join("\n");
  if (OWNER_SIGNAL.test(historyText)) return null;

  return {
    question: "Pertanyaan ini untuk pemda atau perusahaan?",
    multi: false,
    options: [
      { label: "Pemda", value: "Pemda" },
      { label: "Perusahaan", value: "Perusahaan" },
    ],
  };
}
