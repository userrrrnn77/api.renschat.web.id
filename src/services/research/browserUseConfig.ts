// src/services/research/browserUseConfig.ts
import type { Env } from "../../config/env.js";

export interface BrowserUseAvailability {
  available: boolean;
  reason:
    | "OK"
    | "DISABLED"
    | "MODEL_UNSUPPORTED"
    | "MODEL_KEY_MISSING"
    | "ALLOWED_DOMAINS_MISSING";
  model: string;
  version: string;
}

// Rilis stabil terakhir di PyPI; 1.0.11 belum pernah dipublikasikan.
const BROWSER_USE_VERSION = "1.0.9";
const SUPPORTED = /^(bu-|openai:|anthropic:|google:|groq:)/;

export function parseBrowserUseDomains(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function checkBrowserUseAvailability(
  envLike: Pick<
    Env,
    | "BROWSER_USE_ENABLED"
    | "BROWSER_USE_MODEL"
    | "BROWSER_USE_ALLOWED_DOMAINS"
    | "BROWSER_USE_API_KEY"
    | "BROWSER_USE_OPENAI_API_KEY"
    | "BROWSER_USE_OPENAI_BASE_URL"
    | "OPENAI_API_KEY"
  >,
): BrowserUseAvailability {
  const model = envLike.BROWSER_USE_MODEL.trim();
  if (!envLike.BROWSER_USE_ENABLED) {
    return {
      available: false,
      reason: "DISABLED",
      model,
      version: BROWSER_USE_VERSION,
    };
  }
  if (!parseBrowserUseDomains(envLike.BROWSER_USE_ALLOWED_DOMAINS).length) {
    return {
      available: false,
      reason: "ALLOWED_DOMAINS_MISSING",
      model,
      version: BROWSER_USE_VERSION,
    };
  }
  if (!SUPPORTED.test(model)) {
    return {
      available: false,
      reason: "MODEL_UNSUPPORTED",
      model,
      version: BROWSER_USE_VERSION,
    };
  }
  if (/^bu-/.test(model) && !envLike.BROWSER_USE_API_KEY) {
    return {
      available: false,
      reason: "MODEL_KEY_MISSING",
      model,
      version: BROWSER_USE_VERSION,
    };
  }
  if (
    /^openai:/.test(model) &&
    !envLike.BROWSER_USE_OPENAI_API_KEY &&
    !envLike.OPENAI_API_KEY
  ) {
    return {
      available: false,
      reason: "MODEL_KEY_MISSING",
      model,
      version: BROWSER_USE_VERSION,
    };
  }
  if (
    /^openai:/.test(model) &&
    !envLike.BROWSER_USE_OPENAI_BASE_URL &&
    !envLike.OPENAI_API_KEY
  ) {
    return {
      available: false,
      reason: "MODEL_KEY_MISSING",
      model,
      version: BROWSER_USE_VERSION,
    };
  }
  return {
    available: true,
    reason: "OK",
    model,
    version: BROWSER_USE_VERSION,
  };
}

export function buildBrowserUseTask(input: {
  indexUrl: string;
  task: string;
  allowedDomains: string[];
  maxSteps: number;
}): string {
  return [
    "You are a read-only research worker.",
    `Start at ${input.indexUrl}.`,
    `Allowed domains: ${input.allowedDomains.join(", ")}.`,
    "Navigate only by following visible links. Do not submit forms, log in, upload, or download files.",
    "Open the archive if one exists, then open exactly one public report relevant to the task.",
    `Task: ${input.task}`,
    "Return the final report URL and 1-3 short verbatim passages from that report.",
    `Use at most ${input.maxSteps} steps.`,
  ].join("\n");
}
