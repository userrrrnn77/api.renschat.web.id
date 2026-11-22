import { test, expect } from "bun:test";
import {
  choosePassage,
  reviewDocuments,
} from "../../src/services/orchestrator/documentReview.js";
import type { RetrievedChunk } from "../../src/services/rag/types.js";
test("worker output is a bounded index", () => {
  expect(choosePassage("2", 2)).toBe(1);
  expect(choosePassage("3", 2)).toBeNull();
  expect(choosePassage("call tool", 2)).toBeNull();
});
test("one failed review leaves its group's original evidence untouched", async () => {
  const groups = ["a", "b"].map((fileId) =>
    [0, 1].map(
      (idx) =>
        ({
          fileId,
          fileName: fileId,
          chunkId: fileId + idx,
          idx,
          text: "x",
          source: "text" as const,
          rrf: 1,
        }) satisfies RetrievedChunk,
    ),
  );
  const result = await reviewDocuments(
    groups,
    "compare",
    "test",
    new AbortController().signal,
    async (group) => {
      if (group[0]!.fileId === "b") throw Error("timeout");
      return 1;
    },
  );
  expect(result[0]![0]!.idx).toBe(1);
  expect(result[1]).toBe(groups[1]);
});
