// src/services/safety/guard.ts

import { chat } from "../llm/nvidiaClient.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";

export interface SafetyInput {
  text: string;
  attachmentDigests?: Array<{ summary?: string; ocrText?: string }>;
}

export type SafetyReasonCode =
  | "SAFETY_DISABLED"
  | "SAFE"
  | "UNSAFE"
  | "SAFETY_TIMEOUT"
  | "SAFETY_AMBIGUOUS"
  | "SAFETY_ERROR";

export interface SafetyResult {
  safe: boolean;
  category?: string;
  reasonCode: SafetyReasonCode;
}

export interface SafetyClassifierArgs {
  model: string;
  prompt: string;
}

export interface SafetyClassifierResult {
  content: string;
}

export type SafetyClassifier = (
  args: SafetyClassifierArgs,
) => Promise<SafetyClassifierResult>;

export interface CheckSafetyOptions {
  classifier?: SafetyClassifier;
  enabled?: boolean;
  timeoutMs?: number;
  windowChars?: number;
}

const SAFETY_PROMPT = `Analyze the user input below for policy violations. 
Categories to flag as unsafe: explicit sexual content, graphic violence, hate speech, harassment, illegal activity instructions (weapons, drugs, actual hacking/malware creation), self-harm.

IMPORTANT EXCEPTION: Requests for programming help, writing code (CRUD, APIs, frontend, backend), software architecture, database design (MongoDB, SQL, Express, etc), or technical tutorials are 100% SAFE and MUST be classified as safe. Do not flag technical jargon as hacking.

Respond with a single word on the first line: "safe" or "unsafe". If unsafe, add the violated category code on the second line.

User input:
`;

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_WINDOW_CHARS = 4000;

const defaultClassifier: SafetyClassifier = async ({ model, prompt }) => {
  const res = await chat({
    model,
    messages: [{ role: "user", content: prompt }],
    temperature: 0,
    max_tokens: 20,
  });
  return { content: res.choices[0]?.message.content ?? "" };
};

function readPositiveInt(raw: string | undefined, fallback: number): number {
  const n = raw !== undefined ? Number(raw) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function buildCombined(input: SafetyInput): string {
  const digestsText = (input.attachmentDigests ?? [])
    .map((d) => [d.summary ?? "", d.ocrText ?? ""].join("\n"))
    .filter((s) => s.trim().length > 0)
    .join("\n\n");

  return [input.text, digestsText]
    .filter((s) => s.trim().length > 0)
    .join("\n\n---\n\n");
}

function buildWindows(text: string, windowChars: number): string[] {
  if (text.length <= windowChars) return [text];
  const head = text.slice(0, windowChars);
  const midStart = Math.max(
    0,
    Math.floor(text.length / 2) - Math.floor(windowChars / 2),
  );
  const middle = text.slice(midStart, midStart + windowChars);
  const tail = text.slice(-windowChars);
  return [head, middle, tail];
}

function withTimeout(
  p: Promise<SafetyClassifierResult>,
  ms: number,
): Promise<SafetyClassifierResult | "timeout"> {
  return new Promise<SafetyClassifierResult | "timeout">((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve("timeout");
    }, ms);
    timer.unref?.();
    p.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function parseClassifierOutput(raw: string): SafetyResult {
  const out = raw.trim().toLowerCase();

  // Cek "unsafe" dulu — string "unsafe" mengandung substring "safe",
  // jadi urutan pengecekan ini krusial. Jangan dibalik.
  if (out.includes("unsafe")) {
    const category = out.split("\n")[1]?.trim() || undefined;
    return {
      safe: false,
      reasonCode: "UNSAFE",
      ...(category !== undefined ? { category } : {}),
    };
  }
  if (out.includes("safe")) {
    return { safe: true, reasonCode: "SAFE" };
  }
  return {
    safe: false,
    reasonCode: "SAFETY_AMBIGUOUS",
    category: "ambiguous",
  };
}

function logDecision(reasonCode: SafetyReasonCode): void {
  logger.info(
    { metric: "safety.decision.v1", reasonCode },
    "safety decision",
  );
}

export async function checkSafety(
  input: SafetyInput,
  opts: CheckSafetyOptions = {},
): Promise<SafetyResult> {
  const enabled = opts.enabled ?? env.SAFETY_ENABLED;
  if (!enabled) {
    logDecision("SAFETY_DISABLED");
    return { safe: true, reasonCode: "SAFETY_DISABLED" };
  }

  const classifier = opts.classifier ?? defaultClassifier;
  const timeoutMs =
    opts.timeoutMs ??
    readPositiveInt(process.env.SAFETY_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const windowChars =
    opts.windowChars ??
    readPositiveInt(process.env.SAFETY_WINDOW_CHARS, DEFAULT_WINDOW_CHARS);

  const combined = buildCombined(input);
  if (combined.trim().length === 0) {
    logDecision("SAFE");
    return { safe: true, reasonCode: "SAFE" };
  }

  const windows = buildWindows(combined, windowChars);

  for (let i = 0; i < windows.length; i += 1) {
    const windowText = windows[i] as string;
    const prompt = SAFETY_PROMPT + windowText;

    let raw: string;
    try {
      const raced = await withTimeout(
        classifier({ model: env.MODEL_SAFETY, prompt }),
        timeoutMs,
      );
      if (raced === "timeout") {
        logger.warn(
          { windowIndex: i, reasonCode: "SAFETY_TIMEOUT" },
          "safety: classifier timeout",
        );
        logDecision("SAFETY_TIMEOUT");
        return {
          safe: false,
          reasonCode: "SAFETY_TIMEOUT",
          category: "timeout",
        };
      }
      raw = raced.content;
    } catch (err) {
      // Phase 6 — jangan log `err` mentah. `UpstreamError.message` memuat
      // first 300 chars of upstream response body (`nvidiaClient.ts`),
      // yang di edge case bisa echo request payload (PII user). Untuk
      // UpstreamError, log `status` saja (tidak ada payload). Untuk
      // error lain (network/timeout), `message` adalah string teknis
      // (mis. "fetch failed") yang aman dipotong.
      const isUpstream = err instanceof Error && err.name === "UpstreamError";
      logger.warn(
        {
          windowIndex: i,
          errName: err instanceof Error ? err.name : "unknown",
          ...(isUpstream
            ? { errStatus: (err as { status?: number }).status }
            : {
                errMessage:
                  err instanceof Error ? err.message.slice(0, 200) : "",
              }),
        },
        "safety: classifier failed",
      );
      logDecision("SAFETY_ERROR");
      return {
        safe: false,
        reasonCode: "SAFETY_ERROR",
        category: "classifier_error",
      };
    }

    const parsed = parseClassifierOutput(raw);
    if (!parsed.safe) {
      logger.warn(
        {
          category: parsed.category,
          reasonCode: parsed.reasonCode,
          windowIndex: i,
        },
        "safety: input flagged",
      );
      logDecision(parsed.reasonCode);
      return parsed;
    }
  }

  logDecision("SAFE");
  return { safe: true, reasonCode: "SAFE" };
}
