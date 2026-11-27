import "./envDefaults.js";
import { env, type Env } from "../../src/config/env.js";

export const EVAL_ENV: Partial<Env> = {
  HARNESS_ENABLED: true,
  HARNESS_ROUTE_FAST: true,
  MODEL_MAIN: "eval/main",
  MODEL_FAST: "eval/fast",
  REASONING_DEFAULT: "medium",
  MAX_OUTPUT_TOKENS: 4096,
  MEDIA_ENABLED: true,
  PERSONALITY_ENABLED: false,
  HISTORY_TOKEN_BUDGET: 24_000,
  TURN_CONTEXT_TOKEN_TARGET: 48_000,
  ATTACH_INLINE_TOKEN_BUDGET: 12_000,
};

export function pinEnv(overrides: Partial<Env> = {}): () => void {
  const target = env as unknown as Record<string, unknown>;
  const next = { ...EVAL_ENV, ...overrides } as Record<string, unknown>;
  const previous: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(next)) {
    previous[key] = target[key];
    target[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      target[key] = value;
    }
  };
}

export { env };
