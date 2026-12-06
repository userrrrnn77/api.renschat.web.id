// src/services/tools/webReader.ts
//
// Phase 7 — kontrak tunggal untuk pembacaan web. Semua pemanggil (tool
// `web_scrape`, discovery DeepSearch, dan pemanggil lain di masa depan)
// masuk lewat `readWebPage`. Budget per-turn disimpan di AsyncLocalStorage
// yang dibuat `coordinator.runTurn`, sehingga seluruh percobaan lintas
// provider dalam satu turn dibatasi satu counter.
//
// Implementasi bawaan (`builtin`) diimpor secara lazy dari `webScrape.ts`
// untuk memutus siklus import statis: `webScrape.ts` meng-import fungsi
// `readWebPage` dari modul ini, bukan sebaliknya.
import { AsyncLocalStorage } from "node:async_hooks";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";

export type WebReadStatus =
  | "ok"
  | "blocked"
  | "unavailable"
  | "timeout"
  | "aborted"
  | "unsupported"
  | "render_unsafe"
  | "render_disabled"
  | "rate_limited"
  | "budget_exhausted"
  | "invalid"
  | "error";

export interface WebReadBudget {
  readonly maxAttempts: number;
  readonly allowRender: boolean;
  readonly userId: string | undefined;
  attemptsUsed: number;
}

export interface WebReadRequest {
  url: string;
  mode?: "fast" | "render";
  startChar?: number;
  maxChars?: number;
  userId?: string;
  signal?: AbortSignal;
  /** Nama reader; kosong = urutan dari `WEB_READ_PROVIDERS`. */
  provider?: string;
  /** Test-only. Diabaikan di production. */
  allowPrivate?: boolean;
  /** Override env; hanya untuk test/smoke. */
  allowDelegatedPolicy?: boolean;
  /** Override env; hanya untuk test/smoke. */
  allowFallback?: boolean;
  /**
   * Phase 16 — aksi baca deterministik. Bila diisi, `readWebPage`
   * mengabaikan daftar provider dan langsung memakai reader Stagehand.
   */
  action?: WebReadAction;
}

/**
 * Phase 16 — satu aksi baca deterministik. Saat ini hanya satu bentuk:
 * klik kontrol tab lalu ekstrak tabel. Label `clickText` adalah data,
 * bukan instruksi bebas; reader hanya mengizinkan navigasi baca.
 */
export interface WebReadAction {
  kind: "click-then-extract-table";
  /**
   * Teks tab/kontrol yang diklik, mis. "Laporan". Wajib bila `selector`
   * tidak diisi. Saat diisi, reader memakai `stagehand.act()` (LLM-driven).
   */
  clickText?: string;
  /**
   * Selector CSS deterministic (mis. "#laporan"). Bila diisi, reader
   * melewati `act()` dan memakai `page.click(selector)` — masih melalui
   * Stagehand untuk `extract()`, tetapi tidak bergantung pada kualitas
   * model untuk langkah klik. Berguna untuk fixture yang DOM-nya stabil
   * dan untuk memisahkan "pipeline rusak" dari "model lemah" saat smoke.
   */
  selector?: string;
  /** Petunjuk tabel (opsional) untuk disambiguasi. */
  tableHint?: string;
  /** Batas waktu total aksi; default env.STAGEHAND_TOTAL_TIMEOUT_MS. */
  timeoutMs?: number;
}

export interface WebReadActionEvidence {
  clicked: boolean;
  finalUrl: string;
  headers: string[];
  rowCount: number;
  columnCount: number;
}

export interface WebReadResult {
  status: WebReadStatus;
  provider: string;
  originalUrl: string;
  finalUrl: string | null;
  title: string;
  text: string;
  totalChars: number;
  nextStart: number | null;
  truncated: boolean;
  limited: boolean;
  effectiveMode: "fast" | "render";
  /** Phase 8 — "enforced" untuk builtin, "delegated" untuk crawl4ai. */
  destinationPolicy?: "enforced" | "delegated";
  /** Phase 16 — bukti aksi (klik + tabel) untuk audit/SSE. */
  actionEvidence?: WebReadActionEvidence;
  errorCode?: string;
  retryAfterSeconds?: number;
}

export interface WebReader {
  readonly name: string;
  /**
   * Wajib `true`: reader harus mem-pin DNS dan menolak tujuan privat
   * (termasuk redirect/subresource yang dibukanya). Tidak boleh `false`
   * atau `boolean`; tipe ini memaksa deklarasi eksplisit.
   */
  readonly enforcesDestinationPolicy: true;
  read(req: WebReadRequest): Promise<WebReadResult>;
}

/**
 * Phase 8 — reader yang menyerahkan penegakan tujuan ke layanan upstream
 * (mis. Crawl4AI 0.9.x). Hanya dipakai bila
 * `WEB_READ_ALLOW_DELEGATED_POLICY=true`; tidak pernah default.
 */
export interface DelegatedWebReader {
  readonly name: string;
  readonly destinationPolicy: "delegated";
  read(req: WebReadRequest): Promise<WebReadResult>;
}

const readers = new Map<string, WebReader>();
const delegatedReaders = new Map<string, DelegatedWebReader>();

export function registerWebReader(reader: WebReader): void {
  if (reader.enforcesDestinationPolicy !== true) {
    throw new Error(
      `WEB_READER_UNSAFE: provider "${reader.name}" tidak menegakkan kebijakan tujuan`,
    );
  }
  readers.set(reader.name, reader);
}

export function registerDelegatedWebReader(reader: DelegatedWebReader): void {
  delegatedReaders.set(reader.name, reader);
}

export function getWebReader(name: string): WebReader | null {
  return readers.get(name) ?? null;
}

export function activeWebReadProviders(): string[] {
  return env.WEB_READ_PROVIDERS.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

let builtinLoaded = false;
async function ensureBuiltin(): Promise<void> {
  if (builtinLoaded) return;
  builtinLoaded = true;
  if (!getWebReader("builtin")) {
    // Dynamic import memutus siklus statis dengan webScrape.ts.
    const { createBuiltinWebReader } = await import("./webScrape.js");
    registerWebReader(createBuiltinWebReader());
  }
  if (
    env.WEB_READ_ALLOW_DELEGATED_POLICY &&
    env.CRAWL4AI_BASE_URL &&
    !delegatedReaders.has("crawl4ai")
  ) {
    const { createCrawl4aiReader } = await import("./crawl4aiReader.js");
    registerDelegatedWebReader(createCrawl4aiReader());
  }
  if (env.FIRECRAWL_ENABLED && !delegatedReaders.has("firecrawl")) {
    const { createFirecrawlReader } = await import("./firecrawlReader.js");
    registerDelegatedWebReader(createFirecrawlReader());
  }
}

// ─── Budget (per-turn) ─────────────────────────────────────────────

const budgetStore = new AsyncLocalStorage<WebReadBudget>();

export function createWebReadBudget(opts: {
  maxAttempts: number;
  allowRender: boolean;
  userId?: string;
}): WebReadBudget {
  return {
    maxAttempts: opts.maxAttempts,
    allowRender: opts.allowRender,
    userId: opts.userId,
    attemptsUsed: 0,
  };
}

export function withTurnReadBudget<T>(budget: WebReadBudget, run: () => T): T {
  return budgetStore.run(budget, run);
}

export function currentWebReadBudget(): WebReadBudget | null {
  return budgetStore.getStore() ?? null;
}

// ─── Entry point ───────────────────────────────────────────────────

type AnyWebReader = WebReader | DelegatedWebReader;

function resolveReader(
  name: string,
  allowDelegated: boolean,
): AnyWebReader | null {
  const enforced = getWebReader(name);
  if (enforced) return enforced;
  if (allowDelegated) {
    const delegated = delegatedReaders.get(name);
    if (delegated) return delegated;
  }
  return null;
}

/** Fallback dilarang setelah cancel, penolakan kebijakan, rate limit domain,
 *  atau anggaran habis. */
function isFallbackBlocked(result: WebReadResult): boolean {
  if (result.status === "aborted" || result.status === "blocked") return true;
  if (result.status === "budget_exhausted") return true;
  if (result.status === "rate_limited") return true;
  if (result.errorCode === "DOMAIN_RATE_LIMITED") return true;
  return false;
}

/** Fallback hanya jika hasil tidak final atau kosong. */
function shouldFallback(
  result: WebReadResult,
  allowOnEmpty: boolean,
): boolean {
  if (isFallbackBlocked(result)) return false;
  if (result.status !== "ok") return true;
  if (result.limited && allowOnEmpty) return true;
  return false;
}

function emptyResult(
  req: WebReadRequest,
  status: WebReadStatus,
  errorCode: string,
): WebReadResult {
  return {
    status,
    provider: req.action ? "stagehand" : (req.provider ?? "builtin"),
    originalUrl: req.url,
    finalUrl: null,
    title: "",
    text: "",
    totalChars: 0,
    nextStart: null,
    truncated: false,
    limited: true,
    effectiveMode: (req.mode ?? "fast") as "fast" | "render",
    destinationPolicy: "enforced",
    errorCode,
  };
}

let stagehandLoaded = false;

/**
 * Phase 16 — daftarkan reader Stagehand sekali. Config dibangun dari
 * env sehingga modul reader sendiri bebas dari `env` (mudah diuji
 * dengan SDK palsu). Bila test sudah me-register "stagehand", itu yang
 * dipakai — injeksi untuk unit test.
 */
async function ensureStagehandReader(): Promise<WebReader> {
  const existing = getWebReader("stagehand");
  if (existing) return existing;
  if (!stagehandLoaded) {
    stagehandLoaded = true;
    const { createStagehandReader, parseStagehandAllowedHosts } = await import(
      "./stagehandReader.js"
    );
    // Stagehand v4 removed `baseURL` from the built-in model config and
    // validates model names against a per-provider list. A custom
    // OpenAI-compatible endpoint (NVIDIA, OpenRouter, self-hosted) goes
    // through the bring-your-own-LLM `generate` callback instead. Branch
    // on the presence of STAGEHAND_MODEL_BASE_URL so the two paths never
    // mix; env.superRefine enforces the same rule.
    const nvidia = await import("./stagehandNvidia.js");
    const effectiveModel = env.STAGEHAND_MODEL_BASE_URL
      ? nvidia.normalizeStagehandModelName(env.STAGEHAND_MODEL_NAME)
      : env.STAGEHAND_MODEL_NAME;
    if (effectiveModel !== env.STAGEHAND_MODEL_NAME) {
      logger.warn(
        {
          from: env.STAGEHAND_MODEL_NAME,
          to: effectiveModel,
        },
        "STAGEHAND_MODEL_NAME prefix 'openai/' stripped for custom endpoint",
      );
    }
    const model = env.STAGEHAND_MODEL_BASE_URL
      ? {
          kind: "callback" as const,
          generate: nvidia.createNvidiaGenerate({
            model: effectiveModel,
            apiKey: env.STAGEHAND_MODEL_API_KEY ?? "",
            baseURL: env.STAGEHAND_MODEL_BASE_URL,
            onDebug: (message, meta) => logger.debug(meta, message),
          }),
        }
      : {
          kind: "native" as const,
          modelName: env.STAGEHAND_MODEL_NAME,
          ...(env.STAGEHAND_MODEL_API_KEY
            ? { apiKey: env.STAGEHAND_MODEL_API_KEY }
            : {}),
        };
    registerWebReader(
      createStagehandReader({
        allowedHosts: parseStagehandAllowedHosts(env.STAGEHAND_ALLOWED_HOSTS),
        model,
        headless: env.STAGEHAND_HEADLESS,
        clickTimeoutMs: env.STAGEHAND_CLICK_TIMEOUT_MS,
        totalTimeoutMs: env.STAGEHAND_TOTAL_TIMEOUT_MS,
        maxTableRows: env.STAGEHAND_MAX_TABLE_ROWS,
        onWarn: (message, meta) => logger.warn(meta, message),
      }),
    );
  }
  const reader = getWebReader("stagehand");
  if (!reader) throw new Error("STAGEHAND_READER_MISSING");
  return reader;
}

export async function readWebPage(req: WebReadRequest): Promise<WebReadResult> {
  await ensureBuiltin();

  const budget =
    currentWebReadBudget() ??
    createWebReadBudget({
      maxAttempts: env.WEB_READ_MAX_ATTEMPTS_PER_TURN,
      allowRender: env.WEB_SCRAPE_RENDER_ENABLED,
      ...(req.userId !== undefined ? { userId: req.userId } : {}),
    });

  if (budget.attemptsUsed >= budget.maxAttempts) {
    return emptyResult(req, "budget_exhausted", "BUDGET_EXHAUSTED");
  }
  if ((req.mode ?? "fast") === "render" && !budget.allowRender) {
    return emptyResult(req, "render_disabled", "RENDER_DISABLED");
  }

  const allowPrivate =
    env.NODE_ENV !== "production" && req.allowPrivate === true;

  // Phase 16 — aksi deterministik. Opt-in per request; Stagehand tidak
  // pernah ada di WEB_READ_PROVIDERS, jadi discovery dan web_scrape
  // tidak berubah. Aksi memakai tepat satu attempt dari budget turn.
  if (req.action) {
    if (!env.STAGEHAND_ENABLED) {
      return emptyResult(req, "render_disabled", "STAGEHAND_DISABLED");
    }
    if (budget.attemptsUsed >= budget.maxAttempts) {
      return emptyResult(req, "budget_exhausted", "BUDGET_EXHAUSTED");
    }
    budget.attemptsUsed += 1;
    const actionReader = await ensureStagehandReader();
    return actionReader.read({ ...req, mode: "render", allowPrivate });
  }

  const allowDelegated =
    req.allowDelegatedPolicy ?? env.WEB_READ_ALLOW_DELEGATED_POLICY;
  const allowFallback =
    req.allowFallback ??
    (req.provider === undefined && env.WEB_READ_FALLBACK_ENABLED);
  const allowOnEmpty = env.WEB_READ_FALLBACK_ON_EMPTY;

  // Urutan: eksplisit (tanpa fallback) atau dari env.
  const order = req.provider ? [req.provider] : activeWebReadProviders();
  const tried: string[] = [];
  let best: WebReadResult | null = null;
  let last: WebReadResult | null = null;

  const effectiveUserId = budget.userId ?? req.userId;

  const maxAttempts = allowFallback
    ? Math.min(
        order.length,
        env.WEB_READ_FALLBACK_MAX_ATTEMPTS,
        budget.maxAttempts - budget.attemptsUsed,
      )
    : 1;

  for (const name of order) {
    if (tried.length >= maxAttempts) break;
    if (budget.attemptsUsed >= budget.maxAttempts) break;
    if (tried.includes(name)) continue;
    const reader = resolveReader(name, allowDelegated);
    if (!reader) continue;
    tried.push(name);
    budget.attemptsUsed += 1;
    let result: WebReadResult;
    try {
      result = await reader.read({
        ...req,
        allowPrivate,
        ...(effectiveUserId !== undefined ? { userId: effectiveUserId } : {}),
      });
    } catch (err) {
      logger.warn(
        {
          provider: reader.name,
          errName: err instanceof Error ? err.name : "unknown",
          errMessage:
            err instanceof Error ? err.message.slice(0, 200) : "",
        },
        "web reader crashed",
      );
      result = emptyResult(req, "error", "READER_CRASH");
    }
    last = result;
    // Pilih hasil terbaik: prioritaskan ok, lalu yang punya teks.
    if (
      best === null ||
      (result.status === "ok" && best.status !== "ok") ||
      (result.totalChars > best.totalChars && result.status !== "error")
    ) {
      best = result;
    }
    if (!shouldFallback(result, allowOnEmpty)) break;
    if (!allowFallback) break;
  }

  if (best && best.status === "ok") return best;
  if (best && best.totalChars > 0) return best;
  if (last) return last;
  return emptyResult(req, "error", "NO_READER");
}
