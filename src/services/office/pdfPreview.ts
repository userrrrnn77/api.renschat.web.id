// src/services/office/pdfPreview.ts
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { logger } from "../../config/logger.js";
import { AppError } from "../../middleware/error.js";

const convert = promisify(execFile);

const OFFICE_PREVIEW_SUFFIX: Record<string, string> = {
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "docx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation":
    "pptx",
  "application/vnd.ms-powerpoint": "ppt",
};

const MAX_INPUT_BYTES = 100 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 200 * 1024 * 1024;
const CONVERT_TIMEOUT_MS = 90_000;
const MAX_CONCURRENT = 2;

const CACHE_MAX_BYTES = 200 * 1024 * 1024;
const CACHE_MAX_ENTRIES = 20;
const CACHE_TTL_MS = 30 * 60 * 1000;

export function isOfficePreviewMime(mime: string): boolean {
  return Object.hasOwn(OFFICE_PREVIEW_SUFFIX, mime);
}

let activeCount = 0;
const waiters: Array<() => void> = [];

async function acquireSlot(): Promise<void> {
  if (activeCount < MAX_CONCURRENT) {
    activeCount += 1;
    return;
  }
  await new Promise<void>((resolve) => waiters.push(resolve));
  activeCount += 1;
}

function releaseSlot(): void {
  activeCount -= 1;
  const next = waiters.shift();
  if (next) next();
}

interface CacheEntry {
  buffer: Buffer;
  expiresAt: number;
}

const inflight = new Map<string, Promise<Buffer>>();
const cache = new Map<string, CacheEntry>();
let cacheBytes = 0;

function makeKey(fileId: string, version: number): string {
  return `${fileId}:${version}`;
}

function evictOldest(): boolean {
  const firstKey = cache.keys().next().value;
  if (firstKey === undefined) return false;
  const entry = cache.get(firstKey);
  cache.delete(firstKey);
  if (entry) cacheBytes -= entry.buffer.length;
  return true;
}

function storeInCache(key: string, buffer: Buffer): void {
  const prev = cache.get(key);
  if (prev) {
    cache.delete(key);
    cacheBytes -= prev.buffer.length;
  }
  while (
    (cache.size >= CACHE_MAX_ENTRIES ||
      cacheBytes + buffer.length > CACHE_MAX_BYTES) &&
    cache.size > 0
  ) {
    if (!evictOldest()) break;
  }
  cache.set(key, {
    buffer,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
  cacheBytes += buffer.length;
}

export function clearOfficePreviewCache(): void {
  cache.clear();
  cacheBytes = 0;
}

export async function convertOfficeToPdf(
  fileId: string,
  version: number,
  mime: string,
  bytes: Buffer,
): Promise<Buffer> {
  const suffix = OFFICE_PREVIEW_SUFFIX[mime];
  if (!suffix) {
    throw new AppError(
      "UNSUPPORTED_MIME",
      415,
      "Preview not supported for this format",
    );
  }
  if (bytes.length > MAX_INPUT_BYTES) {
    throw new AppError(
      "FILE_TOO_LARGE",
      413,
      "File too large for office preview",
    );
  }

  const key = makeKey(fileId, version);

  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.buffer;
  }
  if (cached) {
    cache.delete(key);
    cacheBytes -= cached.buffer.length;
  }

  const pending = inflight.get(key);
  if (pending) return pending;

  const promise = (async () => {
    await acquireSlot();
    try {
      const pdf = await runConversion(suffix, bytes);
      storeInCache(key, pdf);
      return pdf;
    } finally {
      releaseSlot();
      inflight.delete(key);
    }
  })();

  inflight.set(key, promise);
  return promise;
}

async function runConversion(suffix: string, bytes: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), "rens-office-"));
  try {
    const src = join(dir, `input.${suffix}`);
    await writeFile(src, bytes);

    try {
      await convert(
        "soffice",
        [
          "-env:UserInstallation=" + pathToFileURL(join(dir, "profile")).href,
          "--headless",
          "--norestore",
          "--nolockcheck",
          "--nodefault",
          "--nofirststartwizard",
          "--convert-to",
          "pdf",
          "--outdir",
          dir,
          src,
        ],
        {
          timeout: CONVERT_TIMEOUT_MS,
          killSignal: "SIGKILL",
          maxBuffer: 4 * 1024 * 1024,
        },
      );
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string };
      if (e.code === "ENOENT") {
        logger.error("soffice binary not found; install LibreOffice");
        throw new AppError(
          "CONVERTER_UNAVAILABLE",
          503,
          "Office converter is not installed on this server",
        );
      }
      logger.warn(
        { stderr: e.stderr?.slice(0, 500), code: e.code },
        "office conversion failed",
      );
      throw new AppError(
        "CONVERT_FAILED",
        500,
        "Failed to convert office document",
      );
    }

    const pdfPath = join(dir, "input.pdf");
    let size: number;
    try {
      size = (await stat(pdfPath)).size;
    } catch {
      throw new AppError("CONVERT_FAILED", 500, "Converter produced no output");
    }
    if (size > MAX_OUTPUT_BYTES) {
      throw new AppError(
        "CONVERT_FAILED",
        500,
        "Converted output exceeds size limit",
      );
    }
    return await readFile(pdfPath);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
