// src/services/llm/provider.ts
import type {
  ChatMessage,
  ToolDefinition,
  Usage,
  ToolChoice,
} from "./nvidiaClient.js";

export type ReasoningEffort = "off" | "low" | "medium" | "high";

export interface StreamCompletionInput {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  maxTokens: number;
  reasoning: ReasoningEffort;
  signal: AbortSignal;
}

export interface NormalizedChunk {
  content?: string;
  thinking?: string;
  toolCalls?: Array<{
    index: number;
    id?: string;
    type?: "function";
    function?: { name?: string; arguments?: string };
  }>;
  usage?: Usage;
  finishReason?: string | null;
}

export interface LlmProvider {
  name: string;
  streamCompletion(
    input: StreamCompletionInput,
  ): AsyncGenerator<NormalizedChunk, void, void>;
}

import { metered } from "./turnUsage.js";
import { env } from "../../config/env.js";
import { OpenAICompatProvider } from "./providers/openaiCompat.js";
import { NvidiaProvider } from "./providers/nvidia.js";

export function getProvider(): LlmProvider {
  return metered(
    env.LLM_PROVIDER === "openai_compat"
      ? new OpenAICompatProvider()
      : new NvidiaProvider(),
  );
}
