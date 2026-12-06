// src/services/orchestrator/routeClassifier.ts
//
// Phase 6E — pure route classifier. Used for logging and testing. Does
// NOT drive control flow; the coordinator already makes each decision
// inline (retrieval, harness, agent loop). This function collapses the
// decisions into a single label so acceptance tests can assert which
// route a turn took and so production logs record the same.

export type Route =
  | "direct"
  | "evidence"
  | "retrieval"
  | "clarify_once"
  | "tool";

export interface RouteFileMeta {
  _id: string;
  name: string;
  status: string;
  mime: string;
  origin: string;
}

export interface ClassifyRouteInput {
  text: string;
  attachmentIds: string[];
  files: RouteFileMeta[];
  /** IDs of files that will be inlined as evidence by buildContext. */
  inlinedFileIds: string[];
  /** Number of chunks returned by the actual retrieval step. */
  retrievedChunkCount: number;
  /**
   * Clarification question that the coordinator asked or will ask.
   * Passing a non-null value means the turn went through CLARIFYING.
   */
  needsClarification: { question: string } | null;
  /**
   * Explicit tool intent detected before the agent loop: media, file
   * action, or terminal command. `null` when no explicit intent.
   */
  explicitToolIntent: "media" | "file" | "terminal" | null;
  /** Complexity category from classifyPromptComplexity. */
  complexity: "simple" | "medium" | "complex";
}

export interface RouteDecision {
  route: Route;
  reason: string;
  hasEvidence: boolean;
  attachmentCount: number;
  clarificationQuestion: string | null;
}

export function classifyRoute(input: ClassifyRouteInput): RouteDecision {
  const attachmentCount = input.attachmentIds.length;
  const hasInlined = input.inlinedFileIds.length > 0;

  // 1. Clarification takes precedence: nothing else runs until the user
  //    answers, so the route label is clarify_once.
  if (input.needsClarification) {
    return {
      route: "clarify_once",
      reason: "clarification_needed",
      hasEvidence: false,
      attachmentCount,
      clarificationQuestion: input.needsClarification.question,
    };
  }

  // 2. Explicit tool intent (media generation, file action, terminal).
  if (input.explicitToolIntent) {
    return {
      route: "tool",
      reason: `explicit_${input.explicitToolIntent}`,
      hasEvidence: hasInlined,
      attachmentCount,
      clarificationQuestion: null,
    };
  }

  // 3. Attachments that will be inlined by the context builder.
  if (hasInlined && attachmentCount > 0) {
    return {
      route: "evidence",
      reason: "inlined_attachments",
      hasEvidence: true,
      attachmentCount,
      clarificationQuestion: null,
    };
  }

  // 4. Retrieval returned chunks.
  if (input.retrievedChunkCount > 0) {
    return {
      route: "retrieval",
      reason: "retrieved_chunks",
      hasEvidence: true,
      attachmentCount,
      clarificationQuestion: null,
    };
  }

  // 5. Retrieval was warranted but returned nothing.
  if (
    input.complexity !== "simple" &&
    input.files.length > 0 &&
    attachmentCount === 0
  ) {
    return {
      route: "retrieval",
      reason: "retrieval_no_chunks",
      hasEvidence: false,
      attachmentCount,
      clarificationQuestion: null,
    };
  }

  // 6. Nothing to look up.
  return {
    route: "direct",
    reason: "no_evidence_no_tools",
    hasEvidence: false,
    attachmentCount,
    clarificationQuestion: null,
  };
}
