// src/services/orchestrator/types.ts
import type { Types } from "mongoose";
import type { Block } from "../blocks/schemas.js";
import type { GenerationInput } from "../generation/plan.js";
import type { ChatMessage, Usage } from "../llm/nvidiaClient.js";
import type { IWebSource } from "../../models/Message.js";
import type {
  DeepResearchClaim,
  DeepResearchReport,
  DeepResearchSource,
} from "./deepResearch.js";

export type Phase =
  | "IDLE"
  | "CLARIFYING"
  | "RETRIEVING"
  | "GENERATING"
  | "DONE"
  | "ABORTED"
  | "ERROR";

export type SseSend = (event: string, data: unknown) => void;

export interface OrchestratorHooks {
  /** Phase 1 tidak mengisi. Phase 2: retrieval RAG. */
  retrieveContext?: (input: {
    sessionId: Types.ObjectId;
    userId: Types.ObjectId;
    text: string;
    attachmentIds: string[];
    signal: AbortSignal;
  }) => Promise<{
    systemMessages: ChatMessage[];
    sources: unknown[];
  } | null>;
  /** Phase 14: explicit deep-research pass. Off unless the turn opts in. */
  deepResearch?: {
    /**
     * Phase 1: caller-provided sources (bypass discovery).
     * Phase 2: leave empty and use `query` with the configured provider.
     */
    sources?: DeepResearchSource[];
    /**
     * Phase 2: query to send to the search provider when `sources` is empty.
     * Defaults to the augmented user text if omitted.
     */
    query?: string;
    claims?: DeepResearchClaim[];
  };
}

export interface RunTurnInput {
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  /** Id untuk pesan assistant yang akan dipersist. */
  messageId: Types.ObjectId;
  /** Id pesan user yang sudah dipersist controller (untuk exclusion di history). */
  userMessageId: Types.ObjectId;
  text: string;
  attachmentIds: string[];
  /** Pilihan generation dari FE (opsional, §7.7); di-resolve jadi plan di runTurn. */
  generation?: GenerationInput;
  sseSend: SseSend;
  signal: AbortSignal;
  hooks?: OrchestratorHooks;
  /** Korelasi request → turn → tool (berasal dari X-Request-Id). */
  traceId?: string;
  /** Phase 14: explicit deep-research mode toggle. Default off. */
  deepResearch?: boolean;
  /**
   * Phase 13A — DeepDive: pecah pertanyaan jadi sub-pertanyaan dan
   * jalankan pencarian susulan berbatas. Butuh `DEEP_DIVE_ENABLED`.
   * Default off; bila `DEEP_DIVE_ENABLED=false`, `deepDive` diabaikan
   * dan jalur quick search dipakai (bila `deepResearch` aktif).
   */
  deepDive?: boolean;
  deepThink?: boolean;
}

export interface RunTurnResult {
  status: "done" | "aborted" | "error";
  blocks: Block[];
  usage?: Usage;
  error?: string;
  errorCode?: string;
  truncated?: boolean;
  /** Phase 2 — penyebab truncated spesifik bila diketahui. */
  limitReason?: "tool_calls" | "output_tokens";
  /**
   * Phase 2 — telemetri safety untuk turn ini. Tidak termasuk konten
   * prompt. `completedAtPerfMs` adalah nilai absolut `performance.now()`
   * di proses coordinator; `streamTurn` menguranginya dengan `startedAt`
   * miliknya sendiri (origin sama) untuk menghitung `safetyCompleteMs`.
   */
  safety?: {
    reasonCode: string;
    allowed: boolean;
    durationMs: number;
    completedAtPerfMs: number;
  };
  clarification?: {
    questionId: string;
    question: string;
    answer: string[];
  };
  /** Phase 14: report produced when deep-research mode is enabled. */
  deepResearch?: DeepResearchReport;
  /** Phase 13A: report produced when DeepDive mode is enabled. */
  deepDive?: import("./deepDive.js").DeepDiveReport;
  /** Phase 3: resolved web citations for the DeepSearch answer. */
  webSources?: IWebSource[];
}
