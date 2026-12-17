// src/services/ingest/chunker.ts
import { env } from "../../config/env.js";

const TARGET = env.CHUNK_TARGET_CHARS;
const OVERLAP = env.CHUNK_OVERLAP_CHARS;

const CODE_EXTS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "mts",
  "cts",
  "py",
  "rb",
  "go",
  "rs",
  "java",
  "kt",
  "kts",
  "swift",
  "c",
  "h",
  "cpp",
  "hpp",
  "cc",
  "cs",
  "php",
  "ex",
  "exs",
  "zig",
  "cr",
  "nim",
  "ml",
  "mli",
  "hs",
  "scala",
  "clj",
  "lua",
  "pl",
  "r",
  "jl",
  "dart",
  "vue",
  "svelte",
]);

const CODE_MIMES = new Set([
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "text/typescript",
  "text/x-python",
  "text/x-python-script",
  "text/x-go",
  "text/x-rust",
  "text/x-java",
  "text/x-c",
  "text/x-cpp",
  "text/x-ruby",
  "text/x-php",
  "text/x-swift",
]);

function extOf(name: string | undefined): string {
  return /\.([^.]+)$/.exec(name ?? "")?.[1]?.toLowerCase() ?? "";
}

function isCodeFile(name: string | undefined, mime: string | undefined): boolean {
  if (mime !== undefined && CODE_MIMES.has(mime)) return true;
  return CODE_EXTS.has(extOf(name));
}

function headerFor(name: string | undefined, mime: string | undefined): string {
  if (!name) return "";
  if (isCodeFile(name, mime)) return `// ${name}\n`;
  if (mime === "text/markdown" || /\.(?:md|markdown)$/i.test(name)) {
    return `<!-- ${name} -->\n`;
  }
  return `${name}\n\n`;
}

// Heuristik deklarasi top-level: baris dimulai di kolom 0 dengan salah
// satu keyword berikut (modifier opsional di depan). Indented
// `function`/`class` di dalam fungsi tidak memicu split.
const DECL_LINE =
  /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:pub\s+)?(?:public\s+|private\s+|protected\s+|static\s+|final\s+|abstract\s+)?(?:function|class|def|fn|func|struct|impl|enum|trait|interface|type|const|let|var|module|package|namespace|object)\b/;

function splitAtDeclarations(text: string, target: number): string[] {
  if (text.length <= target) return [text];
  const lines = text.split("\n");
  const out: string[] = [];
  let buf: string[] = [];
  let len = 0;
  for (const line of lines) {
    // Split BEFORE a top-level declaration when we already have content
    // and are at least halfway to target — avoids tiny chunks from
    // consecutive declarations near the top of a file.
    if (DECL_LINE.test(line) && buf.length > 0 && len >= target / 2) {
      out.push(buf.join("\n"));
      buf = [];
      len = 0;
    }
    buf.push(line);
    len += line.length + 1;
    // Hard fallback: single very long declaration still splits at target.
    if (len >= target) {
      out.push(buf.join("\n"));
      buf = [];
      len = 0;
    }
  }
  if (buf.length > 0) out.push(buf.join("\n"));
  return out;
}

function splitAtParagraphs(text: string, target: number): string[] {
  const blocks: string[] = [];
  let buf = "";
  for (const part of text.split(/\n{2,}|\n(?=#{1,6}\s)/)) {
    if (!part) continue;
    if (buf.length + part.length + 2 <= target) {
      buf = buf ? `${buf}\n\n${part}` : part;
    } else {
      if (buf) blocks.push(buf);
      if (part.length > target) {
        let i = 0;
        while (i < part.length) {
          blocks.push(part.slice(i, i + target));
          i += target - OVERLAP;
        }
        buf = "";
      } else {
        buf = part;
      }
    }
  }
  if (buf) blocks.push(buf);
  return blocks;
}

function applyOverlap(blocks: string[], overlap: number): string[] {
  if (blocks.length <= 1) return blocks;
  const out: string[] = [blocks[0]!];
  for (let i = 1; i < blocks.length; i++) {
    const prev = blocks[i - 1]!;
    const tail = prev.length > overlap ? prev.slice(-overlap) : prev;
    out.push(`${tail}\n${blocks[i]}`);
  }
  return out;
}

export interface ChunkOptions {
  /** Nama file; dipakai untuk prefix path tiap chunk + deteksi kode. */
  name?: string;
  /** MIME file; dipakai untuk deteksi kode. */
  mime?: string;
}

/**
 * Pecah teks jadi chunk ~TARGET char.
 *
 * Fase 4 — code-aware:
 * - Untuk file kode (ekstensi/MIME), pecah di batas deklarasi top-level
 *   (function/class/def/fn/func/struct/impl/interface/…), bukan hanya
 *   per paragraf / per TARGET karakter. Overlap TIDAK diterapkan ke
 *   kode karena tiap chunk sudah merupakan unit sintaksis utuh.
 * - Untuk file lain (teks/markdown/CSV), perilaku lama dipertahankan:
 *   paragraf/heading + hard split + overlap OVERLAP char.
 * - Bila `name` diberikan, setiap chunk diawali path file:
 *     • kode    → `// <name>\n`
 *     • markdown→ `<!-- <name> -->\n`
 *     • lainnya → `<name>\n\n`
 *   Efek: embedding dan identifier search mengenali nama file, dan
 *   model yang membaca chunk tahu asal file tanpa join metadata.
 */
export function chunkText(text: string, opts: ChunkOptions = {}): string[] {
  const clean = text.replace(/\r\n/g, "\n");
  if (!clean) return [];

  const header = headerFor(opts.name, opts.mime);
  // Sisakan ruang untuk header agar total chunk <= TARGET.
  const effectiveTarget = Math.max(200, TARGET - header.length);
  const codeAware = isCodeFile(opts.name, opts.mime);

  const pieces = codeAware
    ? splitAtDeclarations(clean, effectiveTarget)
    : splitAtParagraphs(clean, effectiveTarget);

  // Kode: unit sintaksis utuh, overlap karakter merusak struktur.
  const withOverlap = codeAware ? pieces : applyOverlap(pieces, OVERLAP);

  if (!header) return withOverlap;
  return withOverlap.map((piece) => header + piece);
}
