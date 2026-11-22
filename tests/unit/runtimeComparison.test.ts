import { expect, test } from "bun:test";
import {
  comparisonPlan,
  compactEvidence,
} from "../../src/services/orchestrator/comparison.js";
import type { RetrievedChunk } from "../../src/services/rag/types.js";
const chunk = (fileId: string, idx: number): RetrievedChunk => ({
  fileId,
  idx,
  fileName: fileId,
  text: "x".repeat(3000),
  chunkId: fileId + idx,
  source: "text",
  rrf: 1,
});
test("simple turns bypass planning; comparison keeps both documents in budget", () => {
  const docs = [chunk("A", 0), chunk("A", 1), chunk("B", 0)];
  expect(comparisonPlan("halo", docs)).toBeNull();
  const plan = comparisonPlan("bandingkan dua laporan", docs)!;
  const result = compactEvidence(plan.sources, 1000);
  expect(result.map((c) => c.fileId)).toEqual(["A", "B"]);
  expect(result.reduce((n, c) => n + c.text.length, 0)).toBe(1000);
  expect(docs[0]!.text.length).toBe(3000);
});
