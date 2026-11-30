// backend/src/services/chat/codingContext.ts
// Ekstraksi coding context deterministik dari pesan user, history, dan file
// sesi. Tidak memanggil model dan tidak menyentuh telemetry default.
import type { ChatMessage } from "../llm/nvidiaClient.js";
import type { ContextFileDoc, ContextMessage } from "./contextBuilder.js";
import {
  detectLanguage,
  detectLanguageFromPath,
  detectPolyglotFromPath,
  type LanguageId,
  type LanguageInfo,
} from "./codingLanguage.js";

export type CodingIntent =
  | "full_function"
  | "find_replace"
  | "diff"
  | "explain_only"
  | "general";

export type CodingTargetOrigin =
  | "current_attachment"
  | "history"
  | "user_mention";

export interface CodingTargetFile {
  path?: string;
  language: LanguageInfo;
  version?: number;
  origin: CodingTargetOrigin;
}

export interface CodingContext {
  detected: boolean;
  intent: CodingIntent;
  targets: CodingTargetFile[];
  diagnostics: string[];
  polyglotFiles: Array<{ path: string; languages: LanguageId[] }>;
  crossLanguage: boolean;
  languages: LanguageId[];
  duplicateNames: string[];
  askSmallestPath: boolean;
  versionHint?: number;
  notes: string[];
}

const CODING_MARKERS =
  /\b(?:code|kode|fungsi|function|bug|error|debug(?:ging)?|refactor|stack\s?trace|typeerror|referenceerror|syntaxerror|index\s*error|index\s+out\s+of\s+(?:range|bounds)|null\s*pointer|nullpointer|npe|segfault|arithmeticerror|borrow(?:ed|er|ing)?|panic|ts\d{4}|e\d{4}|py\d{4})\b/i;

const FULL_FUNCTION =
  /\b(?:full\s+(?:function|file|code)|fullcode|kode\s+lengkap|fungsi\s+utuh|function\s+utuh)\b/i;

const FIND_REPLACE =
  /\b(?:find\s*(?:\/|&|dan)?\s*replace|FIND\s*(?:\/|&)?\s*REPLACE|patch|blok\s+find)\b/i;

const DIFF = /\b(?:unified\s+diff|patch\s+diff|\bdiff\b)\b/i;

const EXPLAIN_ONLY =
  /\b(?:jelaskan\s+saja|explain\s+only|tanpa\s+kode(?:\s+baru)?|no\s+code|hanya\s+penjelasan|just\s+explain)\b/i;

// Fase 3 — kata kerja perubahan yang secara implisit meminta patch.
// Default kontrak coding RensChat adalah FIND/REPLACE (lihat system
// prompt "Kontrak coding lintas bahasa"), sehingga "fix/perbaiki/ubah"
// dengan source tersedia dianggap find_replace. EXPLAIN_ONLY dan
// FULL_FUNCTION tetap menang karena dicek lebih dulu.
const CHANGE_VERB =
  /\b(?:fix|fixed|fixes|fixing|perbaiki(?:kan)?|betulkan|benerin|ubah|ganti(?:kan)?|update(?:kan)?|refactor(?:ing)?|resolve|address|tackle|handle|solve|hapus(?:kan)?|tambah(?:kan)?|add|tambahkan)\b/i;

const DIAGNOSTIC =
  /\b(?:TS\d{4}|E\d{4}|PY\d{4}|C\d{4}|error\[E\d+\]|panic:\s*\S+|TypeError|ReferenceError|SyntaxError|NullPointerException|ArithmeticError|IndexError|KeyError|ValueError|BorrowError|ENOENT|segfault)\b/g;

const PATH_LIKE =
  /(?:^|[\s`'"(])([\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|kts|c|cc|cpp|h|hpp|cs|sql|rb|php|swift|ex|exs|zig|cr|nim|ml|mli|hs|html|css|scss|json|yaml|yml|toml|md|mdx|sh|bash|zsh|vue|svelte|astro|ipynb))\b/g;

const VERSION_HINT =
  /\b(?:v(\d+)|versi\s+(\d+)|(pertama|kedua|ketiga|keempat|kelima)|(first|second|third|fourth|fifth)|(lama|baru|terbaru|terlama))\b/i;

const NUMBER_WORD: Record<string, number> = {
  pertama: 1,
  first: 1,
  kedua: 2,
  second: 2,
  ketiga: 3,
  third: 3,
  keempat: 4,
  fourth: 4,
  kelima: 5,
  fifth: 5,
};

function detectIntent(text: string, hasSource: boolean): CodingIntent {
  // Urutan prioritas: eksplisit dulu, baru implisit. EXPLAIN_ONLY di
  // depan agar "jelaskan saja, tanpa kode" tidak jadi find_replace
  // walau ada kata kerja perubahan. FULL_FUNCTION dan DIFF eksplisit
  // juga menang atas inferensi implisit.
  if (EXPLAIN_ONLY.test(text)) return "explain_only";
  if (FIND_REPLACE.test(text)) return "find_replace";
  if (DIFF.test(text)) return "diff";
  if (FULL_FUNCTION.test(text)) return "full_function";
  if (hasSource && CHANGE_VERB.test(text)) return "find_replace";
  return "general";
}

function extractDiagnostics(text: string): string[] {
  const matches = text.match(DIAGNOSTIC) ?? [];
  return [...new Set(matches.map((m) => m.trim()))].slice(0, 10);
}

function extractPaths(text: string): string[] {
  const paths = new Set<string>();
  const re = new RegExp(PATH_LIKE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1]) paths.add(m[1]);
  }
  return [...paths];
}

function extractVersionHint(text: string): number | undefined {
  const m = VERSION_HINT.exec(text);
  if (!m) return undefined;
  if (m[1]) return Number(m[1]);
  if (m[2]) return Number(m[2]);
  if (m[3] && NUMBER_WORD[m[3].toLowerCase()] !== undefined) {
    return NUMBER_WORD[m[3].toLowerCase()];
  }
  if (m[4] && NUMBER_WORD[m[4].toLowerCase()] !== undefined) {
    return NUMBER_WORD[m[4].toLowerCase()];
  }
  return undefined;
}

function hasAttachedCodingFile(
  files: ContextFileDoc[],
  attachmentIds: string[],
): boolean {
  const set = new Set(attachmentIds.map(String));
  for (const f of files) {
    if (!set.has(String(f._id))) continue;
    const lang = detectLanguageFromPath(f.name);
    if (lang.language !== "unknown") return true;
    // Even unknown language attachment counts if user attached it explicitly.
    return true;
  }
  return false;
}

export function buildCodingContext(input: {
  currentUserText: string;
  history: ContextMessage[];
  files: ContextFileDoc[];
  attachmentIds: string[];
}): CodingContext {
  const text = input.currentUserText;
  const attachmentSet = new Set(input.attachmentIds.map(String));

  const hasDiagnostic = DIAGNOSTIC.test(text);
  const hasCodingMarker = CODING_MARKERS.test(text);
  const hasPath = extractPaths(text).length > 0;
  const hasCodingAttachment = hasAttachedCodingFile(
    input.files,
    input.attachmentIds,
  );

  const detected =
    hasDiagnostic || hasCodingMarker || hasPath || hasCodingAttachment;

  // Phase 3 — "source tersedia" = ada lampiran coding atau path di
  // teks. Dipakai untuk infer intent find_replace dari kata kerja
  // perubahan ("fix", "perbaiki", "ubah", dst.).
  const hasSource = hasCodingAttachment || hasPath;
  const intent = detectIntent(text, hasSource);
  const diagnostics = extractDiagnostics(text);
  const versionHint = extractVersionHint(text);

  const targets: CodingTargetFile[] = [];
  const seen = new Set<string>();

  for (const path of extractPaths(text)) {
    const key = `mention:${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({
      path,
      language: detectLanguage({ path }),
      origin: "user_mention",
      ...(versionHint !== undefined ? { version: versionHint } : {}),
    });
  }

  for (const f of input.files) {
    const id = String(f._id);
    const isCurrentAttachment = attachmentSet.has(id);
    const lang = detectLanguageFromPath(f.name);
    const fileLanguageKnown = lang.language !== "unknown";
    if (!fileLanguageKnown && !isCurrentAttachment) continue;
    const key = `file:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({
      path: f.name,
      language: lang,
      version: f.version,
      origin: isCurrentAttachment ? "current_attachment" : "history",
    });
  }

  // Deteksi nama sama pada direktori berbeda.
  const nameBuckets = new Map<string, number>();
  for (const t of targets) {
    if (!t.path) continue;
    const name = t.path.split("/").pop() ?? t.path;
    nameBuckets.set(name, (nameBuckets.get(name) ?? 0) + 1);
  }
  const duplicateNames = [...nameBuckets.entries()]
    .filter(([, count]) => count > 1)
    .map(([name]) => name);

  // Polyglot dari daftar file.
  const polyglotFiles: Array<{ path: string; languages: LanguageId[] }> = [];
  for (const f of input.files) {
    const langs = detectPolyglotFromPath(f.name);
    if (langs) polyglotFiles.push({ path: f.name, languages: langs });
  }

  const distinctLanguages = new Set<LanguageId>(
    targets.map((t) => t.language.language),
  );
  const languages = [...distinctLanguages];
  const crossLanguage = distinctLanguages.size > 1;

  const askSmallestPath = detected && targets.length === 0;

  const notes: string[] = [];
  if (duplicateNames.length > 0) {
    notes.push(
      `Nama file duplikat di direktori berbeda: ${duplicateNames.join(", ")}. Cocokkan path dan versi target sebelum menulis patch.`,
    );
  }
  if (polyglotFiles.length > 0) {
    notes.push(
      `File polyglot terdeteksi: ${polyglotFiles
        .map((p) => `${p.path} (${p.languages.join(" + ")})`)
        .join("; ")}. Sebutkan lapisan yang diubah.`,
    );
  }
  if (crossLanguage) {
    notes.push(
      `Tugas lintas bahasa: ${languages.join(", ")}. Jangan memaksa satu toolchain untuk semua sisi.`,
    );
  }
  if (versionHint !== undefined) {
    notes.push(
      `Versi target eksplisit (${versionHint}). Jangan mengganti dengan versi lama.`,
    );
  }
  if (targets.some((t) => t.language.language === "unknown")) {
    notes.push(
      "Ada target dengan bahasa tak dikenal. Diagnosis dari source; sebutkan toolchain yang dibutuhkan dan tandai belum dijalankan.",
    );
  }
  if (askSmallestPath) {
    notes.push(
      "Belum ada source/path target. Minta satu path atau potongan terkecil yang memutuskan diagnosis.",
    );
  }

  return {
    detected,
    intent,
    targets,
    diagnostics,
    polyglotFiles,
    crossLanguage,
    languages,
    duplicateNames,
    askSmallestPath,
    ...(versionHint !== undefined ? { versionHint } : {}),
    notes,
  };
}

export function buildCodingContextBlock(
  ctx: CodingContext,
): ChatMessage | null {
  if (!ctx.detected) return null;

  const lines: string[] = [];
  lines.push("<coding_context>");
  lines.push(`intent: ${ctx.intent}`);
  if (ctx.diagnostics.length > 0) {
    lines.push(`diagnostics: ${ctx.diagnostics.join(", ")}`);
  }
  if (ctx.targets.length > 0) {
    lines.push("targets:");
    for (const t of ctx.targets) {
      const version = t.version !== undefined ? ` v${t.version}` : "";
      const path = t.path ?? "(tanpa path)";
      const toolchain = t.language.toolchainHint
        ? ` toolchain=${t.language.toolchainHint}`
        : "";
      lines.push(
        `- ${path}${version} [${t.language.language}/${t.language.family}]${toolchain} origin=${t.origin}`,
      );
    }
  } else {
    lines.push("targets: (belum ada path/source eksplisit)");
  }
  if (ctx.polyglotFiles.length > 0) {
    lines.push("polyglot:");
    for (const p of ctx.polyglotFiles) {
      lines.push(`- ${p.path}: ${p.languages.join(" + ")}`);
    }
  }
  if (ctx.crossLanguage) {
    lines.push(`cross_language: true (${ctx.languages.join(", ")})`);
  }
  if (ctx.duplicateNames.length > 0) {
    lines.push(`duplicate_names: ${ctx.duplicateNames.join(", ")}`);
  }
  if (ctx.askSmallestPath) {
    lines.push("ask_smallest_path: true");
  }
  for (const note of ctx.notes) {
    lines.push(`note: ${note}`);
  }
  lines.push("</coding_context>");
  return { role: "system", content: lines.join("\n") };
}
