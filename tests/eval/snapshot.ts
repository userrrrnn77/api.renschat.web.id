import { pinEnv } from "./pinEnv.js";
import { classifyTurn } from "../../src/services/harness/harness.js";
import { classifyPromptComplexity } from "../../src/services/rag/promptComplexity.js";
import { rankChunks, recallAtK } from "./lexicalRanker.js";
import { buildRoutingCases, toHarnessInput } from "./fixtures/routingCases.js";
import {
  COMPLEXITY_CASES,
  RAG_CHUNKS,
  RAG_QUERIES,
} from "./fixtures/ragCorpus.js";

export interface EvalSnapshot {
  routing: Record<
    string,
    { complexity: string; model: string; reasoning: string; maxTokens: number }
  >;
  promptComplexity: Record<string, string>;
  recall: Record<string, { at1: number; at3: number }>;
}

export function computeSnapshot(): EvalSnapshot {
  const restore = pinEnv();
  try {
    const routing: EvalSnapshot["routing"] = {};
    for (const rc of buildRoutingCases()) {
      const d = classifyTurn(toHarnessInput(rc));   
      routing[rc.id] = {
        complexity: d.complexity,
        model: d.model,
        reasoning: d.reasoning,
        maxTokens: d.maxTokens,
      };
    }

    const promptComplexity: EvalSnapshot["promptComplexity"] = {};
    for (const cc of COMPLEXITY_CASES) {
      promptComplexity[cc.id] = classifyPromptComplexity({
        text: cc.text,
        attachmentIds: [],
      }).category;
    }

    const recall: EvalSnapshot["recall"] = {};
    for (const q of RAG_QUERIES) {
      const ranked = rankChunks(q.query, RAG_CHUNKS);
      recall[q.id] = {
        at1: recallAtK(ranked, q.relevant, 1),
        at3: recallAtK(ranked, q.relevant, 3),
      };
    }

    return { routing, promptComplexity, recall };
  } finally {
    restore();
  }
}
