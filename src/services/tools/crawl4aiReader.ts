// src/services/tools/crawl4aiReader.ts
//
// Phase 8 — adapter Crawl4AI untuk kontrak Phase 7. Layanan berjalan
// sebagai proses terpisah (Chromium di container), bukan di dalam Bun.
// Kebijakan tujuan untuk redirect/subresource didelegasikan ke server
// Crawl4AI; adapter hanya memvalidasi URL awal (skema, port, kredensial,
// DNS publik). Karena itu reader ini terdaftar sebagai "delegated" dan
// hanya dipakai bila WEB_READ_ALLOW_DELEGATED_POLICY=true.
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import {
  resolvePublicAddress,
  validateScrapeUrl,
  type DnsResolver,
} from "./webScrapeAddressPolicy.js";
import type {
  DelegatedWebReader,
  WebReadRequest,
  WebReadResult,
  WebReadStatus,
} from "./webReader.js";

export const CRAWL4AI_READER_NAME = "crawl4ai";

const MIN_MEANINGFUL_CHARS = 200;

let inFlight = 0;
const waiters: Array<() => void> = [];

async function acquire(): Promise<void> {
  if (inFlight < env.CRAWL4AI_CONCURRENCY) {
    inFlight += 1;
    return;
  }
  await new Promise<void>((resolve) => waiters.push(resolve));
  inFlight += 1;
}

function release(): void {
  inFlight = Math.max(0, inFlight - 1);
  const next = waiters.shift();
  if (next) next();
}

function trimBase(raw: string): string {
  return raw.endsWith("/") ? raw.slice(0, -1) : raw;
}

function mapMarkdown(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const candidates = [
      obj.fit_markdown,
      obj.raw_markdown,
      obj.markdown_with_citations,
      obj.markdown,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        return candidate;
      }
    }
  }
  return "";
}

function readTitle(metadata: unknown): string {
  if (metadata && typeof metadata === "object") {
    const title = (metadata as Record<string, unknown>).title;
    if (typeof title === "string" && title.trim()) return title.trim();
  }
  return "";
}

function mapHttpStatus(status: number): {
  status: WebReadStatus;
  code: string;
} {
  if (status === 401 || status === 403) {
    return { status: "error", code: "CRAWL4AI_AUTH" };
  }
  if (status === 429) {
    return { status: "rate_limited", code: "CRAWL4AI_RATE_LIMITED" };
  }
  if (status >= 500) {
    return { status: "unavailable", code: "CRAWL4AI_UNAVAILABLE" };
  }
  return { status: "error", code: `CRAWL4AI_HTTP_${status}` };
}

async function readJsonCapped(
  res: Response,
  maxBytes: number,
): Promise<unknown> {
  const contentLength = Number(res.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error("CRAWL4AI_RESPONSE_TOO_LARGE");
  }
  const body = res.body;
  if (!body) throw new Error("CRAWL4AI_EMPTY_RESPONSE");
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error("CRAWL4AI_RESPONSE_TOO_LARGE");
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const text = new TextDecoder().decode(
    Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))),
  );
  return JSON.parse(text) as unknown;
}

function buildRequestBody(url: string): unknown {
  return {
    urls: [url],
    browser_config: { type: "BrowserConfig", params: { headless: true } },
    crawler_config: {
      type: "CrawlerRunConfig",
      params: { cache_mode: "bypass" },
    },
  };
}

function firstResult(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== "object") return null;
  const results = (payload as Record<string, unknown>).results;
  if (!Array.isArray(results) || results.length === 0) return null;
  const first = results[0];
  return first && typeof first === "object"
    ? (first as Record<string, unknown>)
    : null;
}

function errorResult(
  req: WebReadRequest,
  status: WebReadStatus,
  code: string,
  retryAfterSeconds?: number,
): WebReadResult {
  return {
    status,
    provider: CRAWL4AI_READER_NAME,
    originalUrl: req.url,
    finalUrl: null,
    title: "",
    text: "",
    totalChars: 0,
    nextStart: null,
    truncated: false,
    limited: true,
    effectiveMode: "render",
    destinationPolicy: "delegated",
    errorCode: code,
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

export function createCrawl4aiReader(
  options: { resolver?: DnsResolver } = {},
): DelegatedWebReader {
  if (!env.CRAWL4AI_BASE_URL) {
    throw new Error(
      "CRAWL4AI_BASE_URL wajib diisi saat reader crawl4ai diaktifkan",
    );
  }
  const baseUrl = trimBase(env.CRAWL4AI_BASE_URL);
  const resolver = options.resolver;

  return {
    name: CRAWL4AI_READER_NAME,
    destinationPolicy: "delegated",
    async read(req: WebReadRequest): Promise<WebReadResult> {
      let target: URL;
      try {
        target = new URL(req.url);
      } catch {
        return errorResult(req, "invalid", "INVALID_ARGS");
      }

      // Pre-flight URL awal. Redirect/subresource didelegasikan ke
      // Crawl4AI (lihat catatan modul).
      try {
        validateScrapeUrl(target, req.allowPrivate === true);
        if (req.allowPrivate !== true) {
          await resolvePublicAddress(target.hostname, resolver, false);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        if (msg.includes("SSRF_BLOCKED")) {
          return errorResult(req, "blocked", "SSRF_BLOCKED");
        }
        if (msg.includes("CONTENT_UNAVAILABLE")) {
          return errorResult(req, "unavailable", "CONTENT_UNAVAILABLE");
        }
        return errorResult(req, "invalid", "INVALID_ARGS");
      }

      const timeoutSignal = AbortSignal.timeout(env.CRAWL4AI_TIMEOUT_MS);
      const combined = req.signal
        ? AbortSignal.any([req.signal, timeoutSignal])
        : timeoutSignal;

      await acquire();
      try {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": "RensChatCrawl4AI/1.0",
        };
        if (env.CRAWL4AI_API_TOKEN) {
          headers.Authorization = `Bearer ${env.CRAWL4AI_API_TOKEN}`;
        }

        let res: Response;
        try {
          res = await fetch(`${baseUrl}/crawl`, {
            method: "POST",
            headers,
            body: JSON.stringify(buildRequestBody(req.url)),
            signal: combined,
          });
        } catch {
          if (req.signal?.aborted) {
            return errorResult(req, "aborted", "ABORTED");
          }
          if (timeoutSignal.aborted) {
            return errorResult(req, "timeout", "TIMEOUT");
          }
          return errorResult(req, "error", "CRAWL4AI_FETCH_FAILED");
        }

        if (!res.ok) {
          const mapped = mapHttpStatus(res.status);
          const retryAfter = res.headers.get("retry-after");
          const seconds =
            retryAfter && /^\d+$/.test(retryAfter)
              ? Number(retryAfter)
              : undefined;
          return errorResult(req, mapped.status, mapped.code, seconds);
        }

        let payload: unknown;
        try {
          payload = await readJsonCapped(res, env.CRAWL4AI_MAX_BYTES);
        } catch (err) {
          if (req.signal?.aborted) {
            return errorResult(req, "aborted", "ABORTED");
          }
          if (timeoutSignal.aborted) {
            return errorResult(req, "timeout", "TIMEOUT");
          }
          const msg = err instanceof Error ? err.message : "";
          if (msg.includes("CRAWL4AI_RESPONSE_TOO_LARGE")) {
            return errorResult(req, "error", "CRAWL4AI_RESPONSE_TOO_LARGE");
          }
          return errorResult(req, "error", "CRAWL4AI_INVALID_JSON");
        }

        const result = firstResult(payload);
        if (!result) {
          return errorResult(req, "unavailable", "CRAWL4AI_NO_RESULT");
        }
        if (result.success !== true) {
          const message =
            typeof result.error_message === "string"
              ? result.error_message
              : "";
          const status: WebReadStatus = /timeout/i.test(message)
            ? "timeout"
            : "error";
          return errorResult(req, status, "CRAWL4AI_CRAWL_FAILED");
        }

        const finalUrl =
          typeof result.url === "string" && result.url ? result.url : req.url;
        let finalHost = req.url;
        try {
          finalHost = new URL(finalUrl).hostname;
        } catch {
          /* pertahankan req.url */
        }

        const text = mapMarkdown(result.markdown);
        const totalChars = text.length;
        const startChar = req.startChar ?? 0;
        const maxChars = req.maxChars ?? totalChars;
        let chunk = text;
        let nextStart: number | null = null;
        if (startChar > 0 || maxChars < totalChars) {
          chunk = text.slice(startChar, startChar + maxChars);
          if (startChar + maxChars < totalChars) {
            nextStart = startChar + maxChars;
          }
        }

        return {
          status: "ok",
          provider: CRAWL4AI_READER_NAME,
          originalUrl: req.url,
          finalUrl,
          title: readTitle(result.metadata) || finalHost,
          text: chunk,
          totalChars,
          nextStart,
          truncated: nextStart !== null,
          limited: totalChars < MIN_MEANINGFUL_CHARS,
          effectiveMode: "render",
          destinationPolicy: "delegated",
        };
      } catch (err) {
        logger.warn(
          {
            provider: CRAWL4AI_READER_NAME,
            errName: err instanceof Error ? err.name : "unknown",
            errMessage: err instanceof Error ? err.message.slice(0, 200) : "",
          },
          "crawl4ai reader failed",
        );
        if (req.signal?.aborted) {
          return errorResult(req, "aborted", "ABORTED");
        }
        if (timeoutSignal.aborted) {
          return errorResult(req, "timeout", "TIMEOUT");
        }
        return errorResult(req, "error", "CRAWL4AI_READER_ERROR");
      } finally {
        release();
      }
    },
  };
}
