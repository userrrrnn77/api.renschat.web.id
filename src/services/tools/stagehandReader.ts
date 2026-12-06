// src/services/tools/stagehandReader.ts
//
// Phase 16 — deterministic read action: open a tab, then extract a table.
// No static `env` import: `webReader.ts` injects config built from env,
// and unit tests inject a fake SDK. The only network policy here is the
// host allowlist + public-address check; the browser is launched
// ephemeral per call and always closed.
import { z } from "zod";
import { isPrivateIp, resolvePublicAddress } from "./webScrapeAddressPolicy.js";
import type {
  WebReadAction,
  WebReadActionEvidence,
  WebReadRequest,
  WebReadResult,
  WebReader,
} from "./webReader.js";

export interface StagehandTable {
  headers: string[];
  rows: string[][];
}

export interface StagehandPage {
  goto(url: string): Promise<unknown>;
  // Stagehand v4 returns a Promise — forcing `string` here caused
  // `String(page.url())` to serialize "[object Promise]".
  url(): string | Promise<string>;
  /**
   * Stagehand v4's `page.click` is `click(x: number, y: number)`, i.e.
   * CDP coordinates — it rejects a CSS selector with Zod errors on
   * `["x"]` / `["y"]`. Do not use it for selector-driven clicks.
   */
  click?(x: number, y: number): Promise<unknown>;
  /**
   * CDP page exposes `evaluate(fn, arg)` for DOM-level work. Used by the
   * deterministic selector mode (bypasses Stagehand's LLM entirely for
   * the click step, so a weak or mis-synced model cannot block it).
   */
  evaluate?<T, A = unknown>(
    pageFunction: (arg: A) => T | Promise<T>,
    arg?: A,
  ): Promise<T>;
}

export interface StagehandInstance {
  act(instruction: string, options?: { timeout?: number }): Promise<unknown>;
  extract(instruction: string, schema: unknown): Promise<{ data?: unknown }>;
  close(): Promise<void>;
}

export interface StagehandBrowser {
  context: { pages(): Promise<StagehandPage[]> };
  close(): Promise<void>;
}

/** Structural subset of @browserbasehq/stagehand@4.4.0. */
export interface StagehandSdk {
  localBrowser: {
    launch(options: { headless: boolean }): Promise<StagehandBrowser>;
  };
  Stagehand: {
    create(options: {
      browser: StagehandBrowser;
      model: Record<string, unknown>;
    }): Promise<StagehandInstance>;
  };
}

// Stagehand v4 only ships five native providers and removed `baseURL` from
// the built-in model config. Custom OpenAI-compatible endpoints (NVIDIA,
// OpenRouter, self-hosted) go through the bring-your-own-LLM `generate`
// callback documented at docs.stagehand.dev/v4/configuration/models.
// Field shape follows the v4 docs verbatim so the SDK can validate the
// result against the schema it requested.
export type StagehandLLMContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface StagehandLLMGenerateParams {
  messages: Array<{
    role: "user" | "assistant";
    content: StagehandLLMContentBlock | StagehandLLMContentBlock[];
  }>;
  systemPrompt?: string;
  temperature?: number;
  responseFormat?:
    | { type: "text" }
    | { type: "json_schema"; name: string; schema: unknown };
}

export interface StagehandLLMGenerateResult {
  role: "assistant";
  content: { type: "text"; text: string };
  outputFormat: "json_schema";
  structuredContent: unknown;
}

export type StagehandGenerateFn = (
  params: StagehandLLMGenerateParams,
) => Promise<StagehandLLMGenerateResult>;

export type StagehandModelConfig =
  | { kind: "native"; modelName: string; apiKey?: string }
  | { kind: "callback"; generate: StagehandGenerateFn };

export interface StagehandReaderConfig {
  allowedHosts: ReadonlySet<string>;
  model: StagehandModelConfig;
  headless: boolean;
  clickTimeoutMs: number;
  totalTimeoutMs: number;
  maxTableRows: number;
  /** Test/smoke hook; default DNS-based public address. */
  resolveAddress?: (hostname: string) => Promise<string>;
  /** Test/smoke hook; default dynamic import of the pinned SDK. */
  loadSdk?: () => Promise<StagehandSdk>;
  onWarn?: (message: string, meta: Record<string, unknown>) => void;
}

const SDK_SPECIFIER = "@browserbasehq/stagehand";

const TABLE_SCHEMA = z.object({
  headers: z.array(z.string()),
  rows: z.array(z.array(z.string())),
});

const TIMEOUT = Symbol("stagehand-timeout");
const ABORTED = Symbol("stagehand-aborted");

/**
 * Stagehand v4's `ActResult` reports success without actually clicking
 * when the LLM returns no actionable element ("No actionable element
 * returned by the LLM"). Treat that as failure so we never extract
 * against the pre-click DOM. Shape follows docs.stagehand.dev/v4:
 * `{ success: boolean, message?: string, actions?: unknown[], actionDescription?: string }`.
 */
function actResultSucceeded(result: unknown): {
  ok: boolean;
  reason: "success" | "success_false" | "no_actions" | "not_object";
  message: string;
} {
  if (result === null || typeof result !== "object") {
    return { ok: false, reason: "not_object", message: "" };
  }
  const outer = result as Record<string, unknown>;
  // Stagehand v4 wraps the ActResult as `{ data: ActResult, metadata }`.
  // Flat forms (older SDKs, tests) have no `data`. Unwrap exactly one
  // level when `data` is an object, otherwise treat the result as flat.
  const inner =
    outer.data !== null &&
    typeof outer.data === "object" &&
    !Array.isArray(outer.data)
      ? (outer.data as Record<string, unknown>)
      : outer;
  const message = typeof inner.message === "string" ? inner.message : "";
  if (inner.success !== true) {
    return { ok: false, reason: "success_false", message };
  }
  if (Array.isArray(inner.actions) && inner.actions.length === 0) {
    return { ok: false, reason: "no_actions", message };
  }
  return { ok: true, reason: "success", message };
}

/**
 * Deterministic DOM-level click, executed inside the page context.
 * Throws `ELEMENT_NOT_FOUND` (as a plain Error with `code`) if the
 * selector matches nothing; the reader converts that to a proper status.
 */
async function clickBySelector(
  page: StagehandPage,
  selector: string,
): Promise<{ ok: true } | { ok: false; reason: "not_found" | "unsupported" }> {
  if (typeof page.evaluate !== "function") return { ok: false, reason: "unsupported" };
  try {
    await page.evaluate((sel: string) => {
      // This function body is serialized and executed in the page
      // context (Chromium), where `document` exists at runtime. The
      // backend tsconfig intentionally omits `lib: ["dom"]`, so the DOM
      // is reached through `globalThis` with a locally-typed shape. Do
      // not reference `document`/`HTMLElement` by name here.
      const g = globalThis as unknown as {
        document?: {
          querySelector: (
            s: string,
          ) => { click?: () => void } | null;
        };
      };
      const el = g.document?.querySelector(sel);
      if (!el || typeof el.click !== "function") {
        const err = new Error("ELEMENT_NOT_FOUND");
        (err as { code?: string }).code = "ELEMENT_NOT_FOUND";
        throw err;
      }
      el.click();
    }, selector);
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("ELEMENT_NOT_FOUND")) return { ok: false, reason: "not_found" };
    throw err;
  }
}

export function parseStagehandAllowedHosts(raw: string): Set<string> {
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

function emptyEvidence(): WebReadActionEvidence {
  return {
    clicked: false,
    finalUrl: "",
    headers: [],
    rowCount: 0,
    columnCount: 0,
  };
}

function baseResult(
  req: WebReadRequest,
  status: WebReadResult["status"],
  errorCode: string | undefined,
  evidence: WebReadActionEvidence,
): WebReadResult {
  return {
    status,
    provider: "stagehand",
    originalUrl: req.url,
    finalUrl: evidence.finalUrl || null,
    title: "",
    text: "",
    totalChars: 0,
    nextStart: null,
    truncated: false,
    limited: true,
    effectiveMode: "render",
    destinationPolicy: "enforced",
    actionEvidence: evidence,
    ...(errorCode ? { errorCode } : {}),
  };
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function defaultLoadSdk(): Promise<StagehandSdk> {
  // Variable specifier keeps `tsc --noEmit` independent from the SDK's
  // transitive types; the pinned version is verified by smoke.
  const specifier = SDK_SPECIFIER;
  return import(specifier).then((mod) => mod as unknown as StagehandSdk);
}

function defaultResolveAddress(hostname: string): Promise<string> {
  return resolvePublicAddress(hostname);
}

function classifyActError(err: unknown): "element_not_found" | "other" {
  const code =
    err !== null && typeof err === "object"
      ? (err as { code?: unknown }).code
      : undefined;
  if (code === "ELEMENT_NOT_FOUND") return "element_not_found";
  const message = err instanceof Error ? err.message.toLowerCase() : "";
  if (
    /not found|could not find|unable to find|no (?:matching )?element/.test(
      message,
    )
  ) {
    return "element_not_found";
  }
  return "other";
}

function toMarkdownTable(
  table: StagehandTable,
  maxRows: number,
): { text: string; truncated: boolean } {
  const rows = table.rows.slice(0, maxRows);
  const truncated = table.rows.length > maxRows;
  const escape = (cell: string): string =>
    String(cell ?? "")
      .replace(/\|/g, "\\|")
      .replace(/\r?\n/g, " ")
      .trim();
  const lines: string[] = [];
  if (table.headers.length > 0) {
    lines.push(`| ${table.headers.map(escape).join(" | ")} |`);
    lines.push(`| ${table.headers.map(() => "---").join(" | ")} |`);
  }
  for (const row of rows) {
    lines.push(`| ${row.map(escape).join(" | ")} |`);
  }
  return { text: lines.join("\n"), truncated };
}

async function runWithDeadline<T>(
  work: Promise<T>,
  ms: number,
  signal?: AbortSignal,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(TIMEOUT), ms);
    timer.unref?.();
  });
  const aborted = signal
    ? new Promise<never>((_, reject) => {
        if (signal.aborted) {
          reject(ABORTED);
          return;
        }
        signal.addEventListener("abort", () => reject(ABORTED), {
          once: true,
        });
      })
    : null;
  try {
    return await Promise.race(
      aborted ? [work, deadline, aborted] : [work, deadline],
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createStagehandReader(
  config: StagehandReaderConfig,
): WebReader {
  const loadSdk = config.loadSdk ?? defaultLoadSdk;
  const resolveAddress = config.resolveAddress ?? defaultResolveAddress;

  return {
    name: "stagehand",
    enforcesDestinationPolicy: true,
    async read(req: WebReadRequest): Promise<WebReadResult> {
      const action: WebReadAction | undefined = req.action;
      if (!action || action.kind !== "click-then-extract-table") {
        return baseResult(
          req,
          "unsupported",
          "ACTION_UNSUPPORTED",
          emptyEvidence(),
        );
      }
      if (!action.clickText && !action.selector) {
        return baseResult(
          req,
          "invalid",
          "ACTION_INVALID",
          emptyEvidence(),
        );
      }

      const initialHost = hostOf(req.url);
      if (!initialHost || !config.allowedHosts.has(initialHost)) {
        return baseResult(
          req,
          "blocked",
          "DESTINATION_NOT_ALLOWED",
          emptyEvidence(),
        );
      }

      if (!req.allowPrivate) {
        try {
          const address = await resolveAddress(initialHost);
          if (isPrivateIp(address)) {
            return baseResult(
              req,
              "blocked",
              "DESTINATION_NOT_ALLOWED",
              emptyEvidence(),
            );
          }
        } catch {
          return baseResult(
            req,
            "blocked",
            "DESTINATION_NOT_ALLOWED",
            emptyEvidence(),
          );
        }
      }

      const evidence = emptyEvidence();
      const totalTimeoutMs = action.timeoutMs ?? config.totalTimeoutMs;

      let browser: StagehandBrowser | null = null;
      let stagehand: StagehandInstance | null = null;
      let cleaned = false;

      const cleanup = async (): Promise<void> => {
        if (cleaned) return;
        cleaned = true;
        if (stagehand) {
          try {
            await stagehand.close();
          } catch (err) {
            config.onWarn?.("stagehand close failed", {
              errName: err instanceof Error ? err.name : "unknown",
            });
          }
          stagehand = null;
        }
        if (browser) {
          try {
            await browser.close();
          } catch (err) {
            config.onWarn?.("stagehand browser close failed", {
              errName: err instanceof Error ? err.name : "unknown",
            });
          }
          browser = null;
        }
      };

      try {
        const work = (async (): Promise<WebReadResult> => {
          const sdk = await loadSdk();
          browser = await sdk.localBrowser.launch({
            headless: config.headless,
          });

          const model: Record<string, unknown> =
            config.model.kind === "callback"
              ? { generate: config.model.generate }
              : {
                  modelName: config.model.modelName,
                  ...(config.model.apiKey
                    ? { apiKey: config.model.apiKey }
                    : {}),
                };

          stagehand = await sdk.Stagehand.create({ browser, model });

          const pages = await browser.context.pages();
          const page = pages[0];
          if (!page) {
            return baseResult(req, "error", "NO_PAGE", evidence);
          }

          await page.goto(req.url);
          evidence.finalUrl = String((await page.url()) ?? "");

          try {
            if (action.selector) {
              // Deterministic path: DOM-level click via page.evaluate.
              // Stagehand's own `page.click` is click(x, y) coordinates —
              // unusable for selectors — and `act()` relies on snapshot
              // element ids that may diverge from execution, so selector
              // mode must not depend on either.
              const clicked = await clickBySelector(page, action.selector);
              if (!clicked.ok) {
                if (clicked.reason === "not_found") {
                  config.onWarn?.("selector mode: element not found", {
                    selector: action.selector,
                  });
                  return baseResult(
                    req,
                    "unavailable",
                    "ELEMENT_NOT_FOUND",
                    evidence,
                  );
                }
                config.onWarn?.(
                  "selector mode: page.evaluate unavailable",
                  { selector: action.selector },
                );
                return baseResult(
                  req,
                  "unsupported",
                  "SELECTOR_MODE_UNAVAILABLE",
                  evidence,
                );
              }
              evidence.clicked = true;
            } else {
              const actResult = await stagehand.act(
                `Click the element whose visible text is exactly "${action.clickText}" ` +
                  `(it may be a button, tab, or link) to open its contents.`,
                { timeout: config.clickTimeoutMs },
              );
              const check = actResultSucceeded(actResult);
              if (!check.ok) {
                config.onWarn?.("stagehand act did not perform an action", {
                  clickText: action.clickText,
                  reason: check.reason,
                  message: check.message.slice(0, 400),
                  actResultPreview: (() => {
                    try {
                      return JSON.stringify(actResult).slice(0, 800);
                    } catch {
                      return String(actResult).slice(0, 800);
                    }
                  })(),
                });
                return baseResult(
                  req,
                  "unavailable",
                  "ACTION_FAILED",
                  evidence,
                );
              }
              evidence.clicked = true;
            }
          } catch (err) {
            const kind = classifyActError(err);
            config.onWarn?.("stagehand act failed", {
              clickText: action.clickText ?? "",
              selector: action.selector ?? "",
              errName: err instanceof Error ? err.name : "unknown",
              errCode:
                err !== null && typeof err === "object"
                  ? String(
                      (err as { code?: unknown }).code ?? "",
                    ).slice(0, 80)
                  : "",
              errMessage:
                err instanceof Error
                  ? err.message.slice(0, 400)
                  : String(err).slice(0, 400),
            });
            return baseResult(
              req,
              "unavailable",
              kind === "element_not_found"
                ? "ELEMENT_NOT_FOUND"
                : "ACTION_FAILED",
              evidence,
            );
          }

          const finalUrl = String((await page.url()) ?? "");
          evidence.finalUrl = finalUrl;
          const finalHost = hostOf(finalUrl);
          if (!finalHost || !config.allowedHosts.has(finalHost)) {
            return baseResult(
              req,
              "blocked",
              "DESTINATION_NOT_ALLOWED",
              evidence,
            );
          }

          const hint = action.tableHint ? ` about ${action.tableHint}` : "";
          const source = action.clickText ?? action.selector ?? "control";
          const extracted = await stagehand.extract(
            `Extract the data table${hint} shown after opening the "${source}" contents. ` +
              "Return every header and every row as plain strings.",
            TABLE_SCHEMA,
          );

          const data = (extracted?.data ?? {}) as Partial<StagehandTable>;
          const table: StagehandTable = {
            headers: Array.isArray(data.headers)
              ? data.headers.map((h) => String(h))
              : [],
            rows: Array.isArray(data.rows)
              ? data.rows.map((row) =>
                  Array.isArray(row) ? row.map((c) => String(c)) : [],
                )
              : [],
          };

          evidence.headers = table.headers;
          evidence.rowCount = table.rows.length;
          evidence.columnCount =
            table.headers.length ||
            table.rows.reduce((max, row) => Math.max(max, row.length), 0);

          if (table.rows.length === 0 && table.headers.length === 0) {
            return baseResult(req, "unavailable", "TABLE_NOT_FOUND", evidence);
          }

          const { text, truncated } = toMarkdownTable(
            table,
            config.maxTableRows,
          );

          return {
            ...baseResult(req, "ok", undefined, evidence),
            title: action.tableHint ?? action.clickText ?? action.selector ?? "",
            text,
            totalChars: text.length,
            truncated,
            limited: false,
          };
        })();

        return await runWithDeadline(work, totalTimeoutMs, req.signal);
      } catch (err) {
        if (err === TIMEOUT) {
          return baseResult(req, "timeout", "STAGEHAND_TIMEOUT", evidence);
        }
        if (err === ABORTED || req.signal?.aborted) {
          return baseResult(req, "aborted", "STAGEHAND_ABORTED", evidence);
        }
        config.onWarn?.("stagehand read failed", {
          errName: err instanceof Error ? err.name : "unknown",
          errMessage:
            err instanceof Error
              ? err.message.slice(0, 400)
              : String(err).slice(0, 400),
        });
        return baseResult(req, "error", "STAGEHAND_ERROR", evidence);
      } finally {
        await cleanup();
      }
    },
  };
}
