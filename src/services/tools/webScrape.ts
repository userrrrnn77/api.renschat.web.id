// src/services/tools/webScrape.ts
import { z } from "zod";
import http from "node:http";
import https from "node:https";
import { URL } from "node:url";
import { registerTool, errorResult, okResult } from "./registry.js";
import {
  readWebPage,
  type WebReadRequest,
  type WebReadResult,
  type WebReadStatus,
  type WebReader,
} from "./webReader.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { redisClient } from "../../config/redis.js";
import {
  checkDomain,
  checkUrlPath,
  checkTitle,
  checkContentScore,
} from "./webScrapeBlocklist.js";
import {
  resolvePublicAddress,
  validateScrapeUrl,
  type DnsResolver,
} from "./webScrapeAddressPolicy.js";
import TurndownService from "turndown";
import sanitizeHtml from "sanitize-html";

const WebScrapeSchema = z.object({
  url: z.string().url().startsWith("http"),
  mode: z.enum(["fast", "render"]).default("fast"),
  startChar: z.number().int().min(0).default(0),
  maxChars: z.number().int().min(100).max(12000).default(8000),
});

const MAX_RESULT_CHARS = 14000;
const UA = "RensChatBot/1.0";

// ─── SSRF & DNS Pinning Helpers ───────────────────────────────────────────

const MIN_MEANINGFUL_CHARS = 200;

export interface FetchOpts {
  signal?: AbortSignal;
  redirectsLeft?: number;
  /** Test-only: allow private IP targets. */
  allowPrivate?: boolean;
  /** Test-only: inject DNS resolver untuk fixture address policy. */
  resolver?: DnsResolver;
}

export class AbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AbortError";
  }
}

export interface SafeResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  finalUrl: string;
}

export async function fetchWithSSRF(
  urlStr: string,
  timeoutMs: number,
  maxBytes: number,
  opts: FetchOpts = {},
): Promise<SafeResponse> {
  const { signal, allowPrivate = false, resolver } = opts;
  const redirectsLeft = opts.redirectsLeft ?? env.WEB_SCRAPE_MAX_REDIRECTS;

  if (signal?.aborted) throw new AbortError("ABORTED");

  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    throw new Error("SSRF_BLOCKED: URL tidak valid");
  }

  // Kebijakan URL terpadu: protokol, port, kredensial.
  validateScrapeUrl(url, allowPrivate);

  // DNS pinning: resolve sekali, koneksi ke IP hasil resolve. Resolver
  // dapat diinjeksi untuk fixture; default memakai dns.lookup.
  const validIp = await resolvePublicAddress(
    url.hostname,
    resolver,
    allowPrivate,
  );

  return new Promise<SafeResponse>((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    let reqRef: http.ClientRequest | null = null;
    let done = false;

    const detach = (): boolean => {
      if (done) return false;
      done = true;
      if (signal) signal.removeEventListener("abort", onAbort);
      return true;
    };

    const onAbort = () => {
      if (!detach()) return;
      try {
        reqRef?.destroy();
      } catch {
        /* noop */
      }
      reject(new AbortError("ABORTED"));
    };

    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const req = client.request(
      {
        hostname: validIp,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: url.pathname + url.search,
        method: "GET",
        headers: {
          "User-Agent": UA,
          Host: url.hostname,
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
        servername: url.hostname,
        timeout: timeoutMs,
      },
      (res) => {
        res.on("error", () => {
          /* swallow; settle via other branches */
        });

        const status = res.statusCode ?? 0;

        if ([301, 302, 303, 307, 308].includes(status)) {
          const location = res.headers.location;
          try {
            res.destroy();
          } catch {
            /* noop */
          }
          if (!detach()) return;
          if (redirectsLeft <= 0) {
            reject(new Error("TOO_MANY_REDIRECTS: Terlalu banyak redirect"));
            return;
          }
          if (!location) {
            reject(
              new Error(
                "CONTENT_UNAVAILABLE: Redirect tanpa Location header",
              ),
            );
            return;
          }
          let nextUrl: string;
          try {
            nextUrl = new URL(location, url).toString();
          } catch {
            reject(
              new Error("CONTENT_UNAVAILABLE: Redirect Location tidak valid"),
            );
            return;
          }
          fetchWithSSRF(nextUrl, timeoutMs, maxBytes, {
            signal,
            allowPrivate,
            resolver,
            redirectsLeft: redirectsLeft - 1,
          })
            .then(resolve)
            .catch(reject);
          return;
        }

        if (status >= 400) {
          try {
            res.destroy();
          } catch {
            /* noop */
          }
          if (!detach()) return;
          reject(status === 429 ? upstreamLimit(res.headers["retry-after"]) : new Error(`CONTENT_UNAVAILABLE: HTTP ${status}`));
          return;
        }

        const contentType = (res.headers["content-type"] || "").toLowerCase();
        const allowedTypes = [
          "text/html",
          "text/plain",
          "application/json",
          "application/xhtml+xml",
          "text/xml",
        ];
        if (!allowedTypes.some((t) => contentType.includes(t))) {
          try {
            res.destroy();
          } catch {
            /* noop */
          }
          if (!detach()) return;
          reject(new Error("UNSUPPORTED_CONTENT_TYPE"));
          return;
        }

        let body = "";
        let bytes = 0;

        res.on("data", (chunk: Buffer) => {
          if (done) return;
          bytes += chunk.length;
          if (bytes > maxBytes) {
            if (!detach()) return;
            try {
              req.destroy();
            } catch {
              /* noop */
            }
            reject(new Error("FETCH_FAILED: Ukuran body melebihi batas"));
            return;
          }
          body += chunk.toString("utf-8");
        });

        res.on("end", () => {
          if (!detach()) return;
          resolve({
            status,
            headers: res.headers,
            body,
            finalUrl: url.toString(),
          });
        });
      },
    );
    reqRef = req;

    req.on("error", (err) => {
      if (!detach()) return;
      reject(new Error(`FETCH_FAILED: ${err.message}`));
    });

    req.on("timeout", () => {
      if (!detach()) return;
      try {
        req.destroy();
      } catch {
        /* noop */
      }
      reject(new Error("TIMEOUT: Koneksi timeout"));
    });

    req.end();
  });
}

// ─── Rate Limit Helper ────────────────────────────────────────────────────

// Reserve one uncached tool read and its expiry in one Redis operation.
const RESERVE_READ = `
  local count = tonumber(redis.call('GET', KEYS[1]) or '0')
  if count >= tonumber(ARGV[1]) then
    local ttl = redis.call('TTL', KEYS[1])
    if ttl < 0 then
      redis.call('EXPIRE', KEYS[1], 3600)
      ttl = 3600
    end
    return math.max(1, ttl)
  end
  redis.call('INCR', KEYS[1])
  if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], 3600) end
  return 0
`;

// Per (user, domain) hourly limit — Phase 7. Fail-open like reserveRead
// so a Redis outage never blocks reading.
async function reserveDomainRead(
  userId: string,
  hostname: string,
): Promise<void> {
  if (!hostname) return;
  const key = `genui:ratelimit:webread:dom:${userId}:${hostname.toLowerCase()}`;
  let retryAfter: number;
  try {
    retryAfter = Number(
      await redisClient.eval(
        RESERVE_READ,
        1,
        key,
        env.WEB_READ_DOMAIN_HOURLY_LIMIT,
      ),
    );
  } catch (err) {
    logger.warn(
      {
        errName: err instanceof Error ? err.name : "unknown",
        errMessage:
          err instanceof Error ? err.message.slice(0, 200) : "",
      },
      "Redis domain rate limit failed, allowing request",
    );
    return;
  }
  if (retryAfter > 0) {
    throw new ScrapeLimitError(
      "RATE_LIMIT",
      `Kuota domain ${hostname} per pengguna tercapai.`,
      retryAfter,
    );
  }
}

async function reserveRead(userId: string): Promise<void> {
  let retryAfter: number;
  try {
    retryAfter = Number(await redisClient.eval(
      RESERVE_READ, 1, `genui:ratelimit:web_scrape:${userId}`, env.WEB_SCRAPE_HOURLY_LIMIT,
    ));
  } catch (err) {
    // Phase 6 — REDIS_URL bisa memuat password; jangan log `err` mentah.
    logger.warn(
      {
        errName: err instanceof Error ? err.name : "unknown",
        errMessage: err instanceof Error ? err.message.slice(0, 200) : "",
      },
      "Redis rate limit failed, allowing request",
    );
    return; // Preserve fail-open behavior when Redis is down.
  }
  if (retryAfter > 0) {
    throw new ScrapeLimitError("RATE_LIMIT", "Kuota scrape RensChat per pengguna tercapai.", retryAfter);
  }
}

// ─── Cache ────────────────────────────────────────────────────────────────

const EXTRACTION_VERSION = env.WEB_SCRAPE_EXTRACTION_VERSION;

export interface CacheEntry {
  title: string;
  text: string;
  finalUrl: string;
}

export function cacheKey(url: string, effectiveMode: "fast" | "render"): string {
  return `genui:web_scrape:v${EXTRACTION_VERSION}:${effectiveMode}:${url}`;
}

async function readCache(
  url: string,
  effectiveMode: "fast" | "render",
): Promise<CacheEntry | null> {
  if (!env.WEB_SCRAPE_CACHE_ENABLED) return null;
  try {
    const raw = await redisClient.get(cacheKey(url, effectiveMode));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CacheEntry;
    if (
      typeof parsed.title !== "string" ||
      typeof parsed.text !== "string" ||
      typeof parsed.finalUrl !== "string"
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function writeCache(
  url: string,
  effectiveMode: "fast" | "render",
  entry: CacheEntry,
): Promise<void> {
  if (!env.WEB_SCRAPE_CACHE_ENABLED) return;
  try {
    await redisClient.set(
      cacheKey(url, effectiveMode),
      JSON.stringify(entry),
      "EX",
      env.WEB_SCRAPE_CACHE_TTL_SECONDS,
    );
  } catch (err) {
    logger.warn(
      {
        errName: err instanceof Error ? err.name : "unknown",
        errMessage: err instanceof Error ? err.message.slice(0, 200) : "",
      },
      "web_scrape cache write failed",
    );
  }
}

// ─── Extraction ───────────────────────────────────────────────────────────

export function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) =>
      String.fromCharCode(parseInt(n, 16)),
    );
}

export function extractTitle(html: string): string {
  // Title harus diambil dari dokumen asli sebelum sanitasi, karena tag
  // <title> tidak termasuk allowedTags sehingga hilang saat sanitasi.
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch) {
    const t = decodeEntities(titleMatch[1].replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
    if (t) return t;
  }
  const ogMatch =
    html.match(
      /<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']+)["']/i,
    ) ||
    html.match(
      /<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:title["']/i,
    );
  if (ogMatch) {
    const t = decodeEntities(ogMatch[1]).replace(/\s+/g, " ").trim();
    if (t) return t;
  }
  return "";
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractContent(html: string): {
  text: string;
  limited: boolean;
} {
  const sanitized = sanitizeHtml(html, {
    allowedTags: sanitizeHtml.defaults.allowedTags.concat(["img", "h1", "h2"]),
    allowedAttributes: {
      ...sanitizeHtml.defaults.allowedAttributes,
      "*": ["class", "id"],
      img: ["src", "alt"],
      a: ["href"],
    },
    nonTextTags: [
      "style",
      "script",
      "noscript",
      "iframe",
      "nav",
      "footer",
      "header",
      "aside",
    ],
  });

  // Prioritaskan <article> lalu <main> bila isinya cukup bermakna.
  const articleMatch = sanitized.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
  const mainMatch = !articleMatch
    ? sanitized.match(/<main[^>]*>([\s\S]*?)<\/main>/i)
    : null;

  let bodyHtml: string;
  if (
    articleMatch &&
    stripTags(articleMatch[1]).length >= MIN_MEANINGFUL_CHARS
  ) {
    bodyHtml = articleMatch[1];
  } else if (
    mainMatch &&
    stripTags(mainMatch[1]).length >= MIN_MEANINGFUL_CHARS
  ) {
    bodyHtml = mainMatch[1];
  } else {
    const bodyMatch = sanitized.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    bodyHtml = bodyMatch ? bodyMatch[1] : sanitized;
  }

  const td = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
  });

  let markdown = td.turndown(bodyHtml);
  markdown = markdown.replace(/\n{3,}/g, "\n\n").trim();

  const limited = markdown.length < MIN_MEANINGFUL_CHARS;
  return { text: markdown, limited };
}

// ─── Fetch modes & orchestration ──────────────────────────────────────────

export interface AttemptOutcome {
  title: string;
  text: string;
  finalUrl: string;
  limited: boolean;
  effectiveMode: "fast" | "render";
}

class ScrapeLimitError extends Error {
  constructor(code: "RATE_LIMIT" | "UPSTREAM_RATE_LIMIT", message: string, retryAfterSeconds?: number) {
    super(message);
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
  readonly code: "RATE_LIMIT" | "UPSTREAM_RATE_LIMIT";
  readonly retryAfterSeconds: number | undefined;
}

function upstreamLimit(header?: string): ScrapeLimitError {
  let seconds: number | undefined;
  if (header) {
    const delay = /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
    if (Number.isFinite(delay)) seconds = Math.max(0, Math.ceil(delay));
  }
  return new ScrapeLimitError("UPSTREAM_RATE_LIMIT", "Situs tujuan mengembalikan HTTP 429.", seconds);
}

async function fetchWithRender(
  urlStr: string,
  signal?: AbortSignal,
): Promise<{ html: string; finalUrl: string; status: number }> {
  // Render mode memakai Playwright/Chromium yang melakukan resolve DNS
  // sendiri setelah page.route's route.continue(). Pemeriksaan DNS di
  // page.route hanyalah pre-check, BUKAN pinning: browser masih bisa
  // terhubung ke alamat lain karena TOCTOU / DNS rebinding. Karena
  // tujuan koneksi aktual tidak dapat dijamin, render gagal tertutup
  // di sini. Fast mode (fetchWithSSRF) melakukan DNS pinning sungguhan
  // dan tetap tersedia.
  void urlStr;
  void signal;
  throw new Error(
    "RENDER_UNSAFE: Mode render tidak dapat menjamin tujuan koneksi; gunakan mode fast.",
  );
}

async function attemptFetch(
  url: string,
  mode: "fast" | "render",
  signal?: AbortSignal,
  allowPrivate = false,
): Promise<AttemptOutcome> {
  if (mode === "render") {
    const { html, finalUrl } = await fetchWithRender(url, signal);
    const title = extractTitle(html);
    const { text, limited } = extractContent(html);
    return { title, text, finalUrl, limited, effectiveMode: "render" };
  }

  const res = await fetchWithSSRF(
    url,
    env.WEB_SCRAPE_TIMEOUT_MS,
    env.WEB_SCRAPE_MAX_BYTES,
    { signal, allowPrivate },
  );
  const title = extractTitle(res.body);
  const { text, limited } = extractContent(res.body);
  return {
    title,
    text,
    finalUrl: res.finalUrl,
    limited,
    effectiveMode: "fast",
  };
}

export async function resolveContent(
  url: string,
  requestedMode: "fast" | "render",
  signal?: AbortSignal,
  allowPrivate = false,
  quotaUserId?: string,
): Promise<AttemptOutcome> {
  // Blocklist domain/path diperiksa di sini agar jalur discovery
  // (yang tidak lewat `run`) tetap mematuhi kebijakan.
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error("INVALID_ARGS: URL tidak valid");
  }
  if (checkDomain(parsedUrl.hostname) || checkUrlPath(url)) {
    throw new Error(
      "CONTENT_BLOCKED: Situs ini masuk dalam daftar blokir (judi/finansial terlarang).",
    );
  }

  // Cache dibedakan per URL + mode efektif + versi ekstraksi.
  let cachedMode = requestedMode;
  let cached = await readCache(url, cachedMode);
  if (!cached && requestedMode === "fast" && env.WEB_SCRAPE_RENDER_ENABLED) {
    cachedMode = "render";
    cached = await readCache(url, cachedMode);
  }
  if (cached) {
    return {
      title: cached.title,
      text: cached.text,
      finalUrl: cached.finalUrl,
      limited: false,
      effectiveMode: cachedMode,
    };
  }

  if (quotaUserId !== undefined) {
    await reserveRead(quotaUserId);
    await reserveDomainRead(quotaUserId, parsedUrl.hostname);
  }
  let outcome = await attemptFetch(url, requestedMode, signal, allowPrivate);

  // JS shell di fast → coba render satu kali bila diizinkan.
  if (
    requestedMode === "fast" &&
    outcome.limited &&
    env.WEB_SCRAPE_RENDER_ENABLED
  ) {
    if (signal?.aborted) throw new AbortError("ABORTED");
    const renderCached = await readCache(url, "render");
    if (renderCached) {
      outcome = {
        title: renderCached.title,
        text: renderCached.text,
        finalUrl: renderCached.finalUrl,
        limited: false,
        effectiveMode: "render",
      };
    } else {
      try {
        const rendered = await attemptFetch(
          url,
          "render",
          signal,
          allowPrivate,
        );
        if (!rendered.limited || rendered.text.length > outcome.text.length) {
          outcome = rendered;
        }
      } catch (err) {
        if (err instanceof AbortError || err instanceof ScrapeLimitError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        // RENDER_UNSAFE adalah perilaku yang diharapkan (fail-closed);
        // jangan log sebagai warning agar tidak banjir di log produksi.
        if (!msg.includes("RENDER_UNSAFE")) {
          logger.warn(
            {
              url,
              errName: err instanceof Error ? err.name : "unknown",
              errMessage: msg.slice(0, 200),
            },
            "web_scrape render fallback failed",
          );
        }
      }
    }
  }

  // Blocklist judul/konten sebelum cache write — jangan simpan hasil
  // yang seharusnya ditolak, dan jangan menandai cache hit untuk
  // konten yang belum diperiksa.
  if (checkTitle(outcome.title)) {
    throw new Error(
      "CONTENT_BLOCKED: Judul halaman terindikasi konten terlarang.",
    );
  }
  if (checkContentScore(outcome.text) > 5) {
    throw new Error(
      "CONTENT_BLOCKED: Konten halaman terindikasi promosi judi/finansial terlarang.",
    );
  }

  // Hanya simpan hasil sukses. Shell/kegagalan tidak di-cache.
  if (!outcome.limited) {
    await writeCache(url, outcome.effectiveMode, {
      title: outcome.title,
      text: outcome.text,
      finalUrl: outcome.finalUrl,
    });
  }

  return outcome;
}

function mapFetchError(err: unknown) {
  if (err instanceof ScrapeLimitError) {
    logger.info({ code: err.code, retryAfterSeconds: err.retryAfterSeconds }, "web_scrape rate limited");
    const hint = err.retryAfterSeconds === undefined ? undefined : { retryAfterSeconds: err.retryAfterSeconds };
    return errorResult(err.code, err.message, hint, MAX_RESULT_CHARS);
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (err instanceof AbortError || msg.includes("ABORTED")) {
    return errorResult("ABORTED", "Dibatalkan", undefined, MAX_RESULT_CHARS);
  }
  if (msg.includes("SSRF_BLOCKED")) {
    return errorResult("SSRF_BLOCKED", msg, undefined, MAX_RESULT_CHARS);
  }
  if (msg.includes("UNSUPPORTED_CONTENT_TYPE")) {
    return errorResult(
      "UNSUPPORTED_CONTENT_TYPE",
      "Tipe konten tidak didukung",
      undefined,
      MAX_RESULT_CHARS,
    );
  }
  if (msg.includes("TOO_MANY_REDIRECTS")) {
    return errorResult("TOO_MANY_REDIRECTS", msg, undefined, MAX_RESULT_CHARS);
  }
  if (msg.includes("TIMEOUT")) {
    return errorResult("TIMEOUT", msg, undefined, MAX_RESULT_CHARS);
  }
  if (msg.includes("CONTENT_UNAVAILABLE")) {
    return errorResult(
      "CONTENT_UNAVAILABLE",
      msg,
      undefined,
      MAX_RESULT_CHARS,
    );
  }
  if (msg.includes("CONTENT_BLOCKED")) {
    return errorResult("CONTENT_BLOCKED", msg, undefined, MAX_RESULT_CHARS);
  }
  if (msg.includes("RENDER_UNSAFE")) {
    return errorResult("RENDER_UNSAFE", msg, undefined, MAX_RESULT_CHARS);
  }
  if (msg.includes("INVALID_ARGS")) {
    return errorResult("INVALID_ARGS", msg, undefined, MAX_RESULT_CHARS);
  }
  return errorResult("FETCH_FAILED", msg, undefined, MAX_RESULT_CHARS);
}

// ─── Tool Definition ──────────────────────────────────────────────────────

export function registerWebScrapeTool(): void {
  registerTool({
    name: "web_scrape",
    kind: "web",
    maxResultChars: MAX_RESULT_CHARS,
    description:
      "Membuka dan membaca halaman web. Gunakan jika user meminta untuk merangkum, mencari informasi dari URL, atau butuh data terbaru dari internet.",
    schema: WebScrapeSchema,
    async run(args, ctx) {
      if (!env.WEB_SCRAPE_ENABLED) {
        return errorResult(
          "DISABLED",
          "Fitur web scrape dinonaktifkan",
          undefined,
          MAX_RESULT_CHARS,
        );
      }

      const a = WebScrapeSchema.parse(args);
      const userId = ctx.userId.toString();
      const signal = ctx.abortSignal;

      if (signal?.aborted) {
        return errorResult("ABORTED", "Dibatalkan", undefined, MAX_RESULT_CHARS);
      }

      // 2. URL validity (domain/path blocklist ada di resolveContent)
      try {
        new URL(a.url);
      } catch {
        return errorResult(
          "INVALID_ARGS",
          "URL tidak valid",
          undefined,
          MAX_RESULT_CHARS,
        );
      }

      // 3. Mode validation
      if (a.mode === "render" && !env.WEB_SCRAPE_RENDER_ENABLED) {
        return errorResult(
          "RENDER_DISABLED",
          "Mode render dinonaktifkan oleh server. Gunakan mode fast.",
          undefined,
          MAX_RESULT_CHARS,
        );
      }

      // 4. Resolve content via webReader (single contract entry point).
      //    Per-turn budget is taken from AsyncLocalStorage set by
      //    coordinator.runTurn, shared with discovery fetches.
      let result: WebReadResult;
      try {
        result = await readWebPage({
          url: a.url,
          mode: a.mode,
          startChar: a.startChar,
          maxChars: a.maxChars,
          userId,
          ...(signal ? { signal } : {}),
        });
      } catch (err) {
        return mapFetchError(err);
      }

      if (result.status !== "ok") {
        const message =
          result.status === "budget_exhausted"
            ? "Batas percobaan baca web untuk turn ini tercapai."
            : result.errorCode ?? `Baca web gagal: ${result.status}`;
        return errorResult(
          result.errorCode ?? result.status.toUpperCase(),
          message,
          result.retryAfterSeconds !== undefined
            ? { retryAfterSeconds: result.retryAfterSeconds }
            : undefined,
          MAX_RESULT_CHARS,
        );
      }

      // 5. Result sudah dipaginasi oleh webReader (startChar/maxChars).
      const finalUrl = result.finalUrl ?? a.url;
      const displayTitle =
        result.title || new URL(finalUrl).hostname;
      const wrappedText = `<web_content source="${finalUrl}">\n${result.text}\n</web_content>`;

      return okResult(
        {
          title: displayTitle,
          url: a.url,
          finalUrl,
          text: wrappedText,
          totalChars: result.totalChars,
          nextStart: result.nextStart,
          truncated: result.truncated,
          limited: result.limited,
          effectiveMode: result.effectiveMode,
        },
        MAX_RESULT_CHARS,
      );
    },
  });
}

/**
 * Phase 7 — implementasi bawaan untuk `webReader`. Dipanggil oleh
 * `webReader.readWebPage` lewat dynamic import sehingga tidak ada siklus
 * import statis. Wajib mendeklarasikan `enforcesDestinationPolicy: true`
 * karena `resolveContent` mem-pin DNS per hop dan menolak privat.
 */
export function createBuiltinWebReader(): WebReader {
  return {
    name: "builtin",
    enforcesDestinationPolicy: true,
    async read(req: WebReadRequest): Promise<WebReadResult> {
      const mapError = (
        err: unknown,
        req: WebReadRequest,
      ): WebReadResult => {
        const msg = err instanceof Error ? err.message : String(err);
        let status: WebReadStatus = "error";
        let errorCode = "FETCH_FAILED";
        let retryAfterSeconds: number | undefined;
        if (err instanceof ScrapeLimitError) {
          status = "rate_limited";
          errorCode = err.code;
          retryAfterSeconds = err.retryAfterSeconds;
        } else if (msg.includes("ABORTED")) {
          status = "aborted";
          errorCode = "ABORTED";
        } else if (msg.includes("SSRF_BLOCKED")) {
          status = "blocked";
          errorCode = "SSRF_BLOCKED";
        } else if (msg.includes("UNSUPPORTED_CONTENT_TYPE")) {
          status = "unsupported";
          errorCode = "UNSUPPORTED_CONTENT_TYPE";
        } else if (msg.includes("TIMEOUT")) {
          status = "timeout";
          errorCode = "TIMEOUT";
        } else if (msg.includes("CONTENT_UNAVAILABLE")) {
          status = "unavailable";
          errorCode = "CONTENT_UNAVAILABLE";
        } else if (msg.includes("CONTENT_BLOCKED")) {
          status = "blocked";
          errorCode = "CONTENT_BLOCKED";
        } else if (msg.includes("RENDER_UNSAFE")) {
          status = "render_unsafe";
          errorCode = "RENDER_UNSAFE";
        } else if (msg.includes("TOO_MANY_REDIRECTS")) {
          errorCode = "TOO_MANY_REDIRECTS";
        } else if (msg.includes("INVALID_ARGS")) {
          status = "invalid";
          errorCode = "INVALID_ARGS";
        }
        return {
          status,
          provider: "builtin",
          originalUrl: req.url,
          finalUrl: null,
          title: "",
          text: "",
          totalChars: 0,
          nextStart: null,
          truncated: false,
          limited: true,
          effectiveMode: (req.mode ?? "fast") as "fast" | "render",
          errorCode,
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        };
      };

      try {
        const outcome = await resolveContent(
          req.url,
          req.mode ?? "fast",
          req.signal,
          req.allowPrivate === true,
          req.userId,
        );
        const totalChars = outcome.text.length;
        const startChar = req.startChar ?? 0;
        const maxChars = req.maxChars ?? totalChars;
        let nextStart: number | null = null;
        let chunk = outcome.text;
        if (startChar > 0 || maxChars < totalChars) {
          chunk = outcome.text.slice(startChar, startChar + maxChars);
          if (startChar + maxChars < totalChars) {
            nextStart = startChar + maxChars;
          }
        }
        return {
          status: "ok",
          provider: "builtin",
          originalUrl: req.url,
          finalUrl: outcome.finalUrl,
          title: outcome.title,
          text: chunk,
          totalChars,
          nextStart,
          truncated: nextStart !== null,
          limited: outcome.limited,
          effectiveMode: outcome.effectiveMode,
        };
      } catch (err) {
        return mapError(err, req);
      }
    },
  };
}
