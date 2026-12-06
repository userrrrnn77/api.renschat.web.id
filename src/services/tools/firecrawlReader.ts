// src/services/tools/firecrawlReader.ts
//
// Phase 9 — adapter Firecrawl untuk kontrak Phase 7/8. Firecrawl membuka
// koneksi ke target dengan Chromium-nya sendiri dan tidak dapat dipin
// DNS oleh proses Bun. Karena itu reader ini terdaftar sebagai
// `DelegatedWebReader` (`destinationPolicy: "delegated"`) dan hanya
// dipakai bila opt-in. Adapter hanya memvalidasi URL awal: skema, port,
// kredensial, dan resolve DNS publik. Cookie, header auth, dan attachment
// pengguna tidak pernah diteruskan.
import { env } from "../../config/env.js";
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

export const FIRECRAWL_READER_NAME = "firecrawl";

const MIN_MEANINGFUL_CHARS = 200;

function trimBase(raw: string): string {
  return raw.endsWith("/") ? raw.slice(0, -1) : raw;
}

function errorResult(
  req: WebReadRequest,
  status: WebReadStatus,
  code: string,
  retryAfterSeconds?: number,
): WebReadResult {
  return {
    status,
    provider: FIRECRAWL_READER_NAME,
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

async function readJsonCapped(
  res: Response,
  maxBytes: number,
): Promise<unknown> {
  const contentLength = Number(res.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error("FIRECRAWL_RESPONSE_TOO_LARGE");
  }
  const body = res.body;
  if (!body) throw new Error("FIRECRAWL_EMPTY_RESPONSE");
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error("FIRECRAWL_RESPONSE_TOO_LARGE");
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

function mapHttpStatus(status: number): {
  status: WebReadStatus;
  code: string;
} {
  if (status === 401 || status === 403) {
    return { status: "error", code: "FIRECRAWL_AUTH" };
  }
  if (status === 402) {
    return { status: "error", code: "FIRECRAWL_INSUFFICIENT_CREDITS" };
  }
  if (status === 429) {
    return { status: "rate_limited", code: "FIRECRAWL_RATE_LIMITED" };
  }
  if (status >= 500) {
    return { status: "unavailable", code: "FIRECRAWL_UNAVAILABLE" };
  }
  return { status: "error", code: `FIRECRAWL_HTTP_${status}` };
}

export function createFirecrawlReader(
  options: { resolver?: DnsResolver } = {},
): DelegatedWebReader {
  if (!env.FIRECRAWL_BASE_URL) {
    throw new Error(
      "FIRECRAWL_BASE_URL wajib diisi saat reader firecrawl diaktifkan",
    );
  }
  const baseUrl = trimBase(env.FIRECRAWL_BASE_URL);
  const version = env.FIRECRAWL_API_VERSION;
  const resolver = options.resolver;

  return {
    name: FIRECRAWL_READER_NAME,
    destinationPolicy: "delegated",
    async read(req: WebReadRequest): Promise<WebReadResult> {
      let target: URL;
      try {
        target = new URL(req.url);
      } catch {
        return errorResult(req, "invalid", "INVALID_ARGS");
      }

      // Pre-flight URL awal. URL bertoken dan kredensial ditolak sebelum
      // dikirim ke layanan eksternal. Cookie tidak pernah dikirim.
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

      const timeoutSignal = AbortSignal.timeout(env.FIRECRAWL_TIMEOUT_MS);
      const combined = req.signal
        ? AbortSignal.any([req.signal, timeoutSignal])
        : timeoutSignal;

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "RensChatFirecrawl/1.0",
      };
      if (env.FIRECRAWL_API_KEY) {
        headers.Authorization = `Bearer ${env.FIRECRAWL_API_KEY}`;
      }

      let res: Response;
      try {
        res = await fetch(`${baseUrl}/${version}/scrape`, {
          method: "POST",
          headers,
          body: JSON.stringify({ url: req.url, formats: ["markdown"] }),
          signal: combined,
        });
      } catch {
        if (req.signal?.aborted) {
          return errorResult(req, "aborted", "ABORTED");
        }
        if (timeoutSignal.aborted) {
          return errorResult(req, "timeout", "TIMEOUT");
        }
        return errorResult(req, "error", "FIRECRAWL_FETCH_FAILED");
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
        payload = await readJsonCapped(res, env.FIRECRAWL_MAX_BYTES);
      } catch (err) {
        if (req.signal?.aborted) {
          return errorResult(req, "aborted", "ABORTED");
        }
        if (timeoutSignal.aborted) {
          return errorResult(req, "timeout", "TIMEOUT");
        }
        const msg = err instanceof Error ? err.message : "";
        if (msg.includes("FIRECRAWL_RESPONSE_TOO_LARGE")) {
          return errorResult(req, "error", "FIRECRAWL_RESPONSE_TOO_LARGE");
        }
        return errorResult(req, "error", "FIRECRAWL_INVALID_JSON");
      }

      const success = (payload as { success?: boolean })?.success;
      if (success === false) {
        return errorResult(req, "error", "FIRECRAWL_UNSUCCESSFUL");
      }
      const data = (payload as { data?: unknown })?.data;
      if (!data || typeof data !== "object") {
        return errorResult(req, "unavailable", "FIRECRAWL_NO_DATA");
      }

      const markdown = (data as { markdown?: unknown })?.markdown;
      const text = typeof markdown === "string" ? markdown : "";
      const metadata = (data as { metadata?: unknown })?.metadata;
      let title = "";
      let finalUrl = req.url;
      if (metadata && typeof metadata === "object") {
        const meta = metadata as Record<string, unknown>;
        if (typeof meta.title === "string" && meta.title.trim()) {
          title = meta.title.trim();
        }
        if (typeof meta.sourceURL === "string" && meta.sourceURL) {
          finalUrl = meta.sourceURL;
        }
      }
      let fallbackHost = req.url;
      try {
        fallbackHost = new URL(finalUrl).hostname;
      } catch {
        /* pertahankan req.url */
      }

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
        provider: FIRECRAWL_READER_NAME,
        originalUrl: req.url,
        finalUrl,
        title: title || fallbackHost,
        text: chunk,
        totalChars,
        nextStart,
        truncated: nextStart !== null,
        limited: totalChars < MIN_MEANINGFUL_CHARS,
        effectiveMode: "render",
        destinationPolicy: "delegated",
      };
    },
  };
}
