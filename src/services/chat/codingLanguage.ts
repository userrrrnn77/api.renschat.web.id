// backend/src/services/chat/codingLanguage.ts
// Deteksi bahasa deterministik dari path/shebang/konten. Tanpa LLM.
// Semua keputusan harus stabil lintas pemanggilan agar cocok dengan cache.

export type LanguageId =
  | "typescript"
  | "tsx"
  | "javascript"
  | "jsx"
  | "python"
  | "go"
  | "rust"
  | "java"
  | "kotlin"
  | "c"
  | "cpp"
  | "csharp"
  | "sql"
  | "ruby"
  | "php"
  | "swift"
  | "html"
  | "css"
  | "scss"
  | "json"
  | "yaml"
  | "toml"
  | "markdown"
  | "shell"
  | "unknown";

export type LanguageFamily =
  | "compiled"
  | "interpreted"
  | "query"
  | "markup"
  | "config"
  | "unknown";

export interface LanguageInfo {
  language: LanguageId;
  family: LanguageFamily;
  /** Hint, bukan paksaan. Jangan dijalankan jika tidak tersedia di env. */
  toolchainHint?: string;
}

type ExtEntry = Omit<LanguageInfo, "language"> & { language: LanguageId };

const EXT_MAP: Record<string, ExtEntry> = {
  ".ts": {
    language: "typescript",
    family: "compiled",
    toolchainHint: "tsc --noEmit / bun test",
  },
  ".tsx": {
    language: "tsx",
    family: "compiled",
    toolchainHint: "tsc --noEmit / bun test",
  },
  ".js": { language: "javascript", family: "interpreted" },
  ".jsx": { language: "jsx", family: "interpreted" },
  ".mjs": { language: "javascript", family: "interpreted" },
  ".cjs": { language: "javascript", family: "interpreted" },
  ".py": {
    language: "python",
    family: "interpreted",
    toolchainHint: "python -m pytest / python -m unittest",
  },
  ".go": { language: "go", family: "compiled", toolchainHint: "go test ./..." },
  ".rs": { language: "rust", family: "compiled", toolchainHint: "cargo test" },
  ".java": {
    language: "java",
    family: "compiled",
    toolchainHint: "mvn test / gradle test",
  },
  ".kt": {
    language: "kotlin",
    family: "compiled",
    toolchainHint: "gradle test",
  },
  ".kts": { language: "kotlin", family: "compiled" },
  ".c": { language: "c", family: "compiled" },
  ".cc": { language: "cpp", family: "compiled" },
  ".cpp": { language: "cpp", family: "compiled" },
  ".hpp": { language: "cpp", family: "compiled" },
  ".h": { language: "c", family: "compiled" },
  ".cs": {
    language: "csharp",
    family: "compiled",
    toolchainHint: "dotnet test",
  },
  ".sql": { language: "sql", family: "query" },
  ".rb": {
    language: "ruby",
    family: "interpreted",
    toolchainHint: "rspec / minitest",
  },
  ".php": { language: "php", family: "interpreted", toolchainHint: "phpunit" },
  ".swift": { language: "swift", family: "compiled" },
  ".html": { language: "html", family: "markup" },
  ".css": { language: "css", family: "markup" },
  ".scss": { language: "scss", family: "markup" },
  ".json": { language: "json", family: "config" },
  ".yaml": { language: "yaml", family: "config" },
  ".yml": { language: "yaml", family: "config" },
  ".toml": { language: "toml", family: "config" },
  ".md": { language: "markdown", family: "markup" },
  ".mdx": { language: "markdown", family: "markup" },
  ".sh": { language: "shell", family: "interpreted" },
  ".bash": { language: "shell", family: "interpreted" },
  ".zsh": { language: "shell", family: "interpreted" },
};

const POLYGLOT_EXT_MAP: Record<string, LanguageId[]> = {
  ".vue": ["html", "typescript", "javascript", "css"],
  ".svelte": ["html", "typescript", "javascript", "css"],
  ".astro": ["html", "typescript", "javascript", "css"],
  ".ipynb": ["python", "markdown", "json"],
  ".md": ["markdown"],
  ".mdx": ["markdown"],
};

export function detectLanguageFromPath(path: string): LanguageInfo {
  const match = /\.[a-z0-9]+$/i.exec(path.toLowerCase());
  if (!match) return { language: "unknown", family: "unknown" };
  const entry = EXT_MAP[match[0]];
  if (!entry) return { language: "unknown", family: "unknown" };
  return {
    language: entry.language,
    family: entry.family,
    ...(entry.toolchainHint !== undefined
      ? { toolchainHint: entry.toolchainHint }
      : {}),
  };
}

export function detectLanguageFromShebang(shebang: string): LanguageInfo {
  const lower = shebang.toLowerCase();
  if (/\bpython(\d(?:\.\d+)?)?\b/.test(lower))
    return { language: "python", family: "interpreted" };
  if (/\bbun\b/.test(lower))
    return { language: "typescript", family: "compiled" };
  if (/\bnode\b/.test(lower))
    return { language: "javascript", family: "interpreted" };
  if (/\bruby\b/.test(lower))
    return { language: "ruby", family: "interpreted" };
  if (/\b(?:ba|z)?sh\b/.test(lower))
    return { language: "shell", family: "interpreted" };
  return { language: "unknown", family: "unknown" };
}

export function detectLanguageFromContent(content: string): LanguageInfo {
  if (!content) return { language: "unknown", family: "unknown" };
  if (content.startsWith("#!")) {
    const firstLine = content.split("\n", 1)[0] ?? "";
    const fromShebang = detectLanguageFromShebang(firstLine);
    if (fromShebang.language !== "unknown") return fromShebang;
  }
  if (
    /^\s*package\s+\w+\s*$/m.test(content) &&
    /\bfunc\s+\w+\s*\(/.test(content)
  ) {
    return { language: "go", family: "compiled" };
  }
  if (/\bfn\s+\w+\s*\(/.test(content) && /\blet\s+mut\b/.test(content)) {
    return { language: "rust", family: "compiled" };
  }
  if (
    /^\s*(?:def|async\s+def)\s+\w+\s*\(/m.test(content) &&
    /:\s*$/m.test(content)
  ) {
    return { language: "python", family: "interpreted" };
  }
  // C/C++: header C punya titik (`stdio.h`, `stdlib.h`, `string.h`)
  // sehingga `\w+` gagal dan bahasa jatuh ke unknown. `[\w.]+`
  // menangkap nama header dengan ekstensi. Setelah itu pisahkan C dari
  // C++ lewat penanda stdlib C++ (`std::`) atau header C++ yang lazim.
  if (/#include\s*<[\w.]+>/.test(content)) {
    const cppMarkers =
      /std::|#include\s*<(?:iostream|vector|string|memory|algorithm|functional|utility|map|set|unordered_map|unordered_set|thread|mutex|optional|variant)>/;
    return cppMarkers.test(content)
      ? { language: "cpp", family: "compiled" }
      : { language: "c", family: "compiled" };
  }
  if (
    /\bpublic\s+(?:static\s+)?(?:class|void|final)\b/.test(content) ||
    /\bclass\s+\w+\s*\{[\s\S]*\bpublic\s+/.test(content)
  ) {
    return { language: "java", family: "compiled" };
  }
  if (
    /\bSELECT\b[\s\S]*\bFROM\b/i.test(content) &&
    /\b(?:WHERE|JOIN|GROUP\s+BY|ORDER\s+BY|LIMIT)\b/i.test(content)
  ) {
    return { language: "sql", family: "query" };
  }
  if (
    /^\s*(?:import|export)\s+/m.test(content) &&
    /\b(?:interface|type\s+\w+\s*=)\b/.test(content)
  ) {
    return { language: "typescript", family: "compiled" };
  }
  if (
    /^\s*(?:import|export)\s+/m.test(content) &&
    /\b(?:function|const|let)\b/.test(content)
  ) {
    return { language: "javascript", family: "interpreted" };
  }
  if (/\bdefmodule\s+[A-Z]\w*\s+do\b/.test(content)) {
    return { language: "unknown", family: "unknown" };
  }
  return { language: "unknown", family: "unknown" };
}

export function detectLanguage(input: {
  path?: string;
  content?: string;
  shebang?: string;
}): LanguageInfo {
  if (input.path) {
    const fromPath = detectLanguageFromPath(input.path);
    if (fromPath.language !== "unknown") return fromPath;
  }
  if (input.shebang) {
    const fromShebang = detectLanguageFromShebang(input.shebang);
    if (fromShebang.language !== "unknown") return fromShebang;
  }
  if (input.content) {
    return detectLanguageFromContent(input.content);
  }
  return { language: "unknown", family: "unknown" };
}

/**
 * Untuk file polyglot yang memang menyatukan beberapa bahasa. Mengembalikan
 * null jika file bukan polyglot atau ekstensinya tidak dikenal.
 */
export function detectPolyglotFromPath(path: string): LanguageId[] | null {
  const match = /\.[a-z0-9]+$/i.exec(path.toLowerCase());
  if (!match) return null;
  return POLYGLOT_EXT_MAP[match[0]] ?? null;
}
