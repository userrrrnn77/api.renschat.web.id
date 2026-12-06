// scripts/browserUseSmoke.ts
//
// Live smoke for Phase 17. Needs:
//   BROWSER_USE_ENABLED=true
//   BROWSER_USE_ALLOWED_DOMAINS=127.0.0.1
//   BROWSER_USE_MODEL + key(s)
//   Chrome/Chromium installed
//   uv pip install 'browser-use==1.0.9'
// Prints public status only; no browser-use reasoning is logged.
//
// The fixture is served on 127.0.0.1 — a literal IP. Browser-use's
// `block_ip_addresses` (default true in our worker env) refuses raw-IP
// navigation; the smoke passes `blockIpAddresses: false` to the runner.
import { createServer } from "node:http";
import { env } from "../src/config/env.js";
import {
  checkBrowserUseAvailability,
  parseBrowserUseDomains,
} from "../src/services/research/browserUseConfig.js";
import { createPythonBrowserUseRunner } from "../src/services/research/browserUseRunner.js";

const HTML_INDEX = `<!doctype html><html><body>
<h1>Index</h1><a href="/archive.html">Archive</a>
</body></html>`;

const HTML_ARCHIVE = `<!doctype html><html><body>
<h1>Archive</h1><a href="/report.html">Report Q1</a>
</body></html>`;

const HTML_REPORT = `<!doctype html><html><body>
<h1>Report Q1</h1>
<p>Biaya lingkungan Q1 2025 sebesar 100 juta rupiah.</p>
<p>Program berjalan sesuai target.</p>
</body></html>`;

async function main(): Promise<number> {
  const availability = checkBrowserUseAvailability(env);
  console.log(JSON.stringify(availability, null, 2));
  if (!availability.available) {
    console.error("SKIPPED: browser-use unavailable");
    return 2;
  }

  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    const html =
      url === "/archive.html"
        ? HTML_ARCHIVE
        : url === "/report.html"
          ? HTML_REPORT
          : HTML_INDEX;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  const port =
    address !== null && typeof address === "object" ? address.port : 0;
  const indexUrl = `http://127.0.0.1:${port}/`;

  const ac = new AbortController();
  const timeout = setTimeout(
    () => ac.abort(),
    env.BROWSER_USE_TIMEOUT_MS + 30_000,
  );
  timeout.unref?.();

  try {
    const runner = createPythonBrowserUseRunner();
    const result = await runner.run(
      {
        jobId: "smoke",
        indexUrl,
        task: "Find one public environmental cost report from the archive. Return its URL and 1-3 short passages.",
        allowedDomains: parseBrowserUseDomains(env.BROWSER_USE_ALLOWED_DOMAINS),
        maxSteps: env.BROWSER_USE_MAX_STEPS,
        timeoutMs: env.BROWSER_USE_TIMEOUT_MS,
        tokenBudget: env.BROWSER_USE_TOKEN_BUDGET,
        headless: env.BROWSER_USE_HEADLESS,
        python: env.BROWSER_USE_PYTHON,
        model: env.BROWSER_USE_MODEL,
        ...(env.BROWSER_USE_API_KEY ? { apiKey: env.BROWSER_USE_API_KEY } : {}),
        ...(env.BROWSER_USE_OPENAI_API_KEY
          ? { openAiApiKey: env.BROWSER_USE_OPENAI_API_KEY }
          : {}),
        ...(env.BROWSER_USE_OPENAI_BASE_URL
          ? { openAiBaseUrl: env.BROWSER_USE_OPENAI_BASE_URL }
          : {}),
        blockIpAddresses: false,
        onProgress: (message) => {
          // Stream to stderr so terminal users see browser-use's own logs
          // live (Chromium download, LLM steps, retries) instead of a
          // silent 30-120s wait.
          process.stderr.write(`[bu] ${message}\n`);
        },
      },
      ac.signal,
    );
    console.log(
      JSON.stringify(
        {
          status: result.status,
          finalUrl: result.finalUrl,
          passages: result.passages,
          usageTotalTokens: result.usageTotalTokens,
          errorCode: result.errorCode,
          errorMessage: result.errorMessage,
        },
        null,
        2,
      ),
    );
    return result.status === "ok" && result.passages.length > 0 ? 0 : 1;
  } finally {
    clearTimeout(timeout);
    await new Promise<void>((r) => server.close(() => r()));
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
