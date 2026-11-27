import { AI_MODEL_NAME } from "./systemPrompt.js";

export type IdentityKind = "who" | "runtime_model" | "origin";

const TECHNICAL_BLOCK =
  /\b(?:mongodb|database|data\s*model|model\s*data|schema|collection|query|index|agregasi|aggregate|sql|tabel|machine\s*learning|fine-?tun|embedding|openai|anthropic|gemini|claude|gpt|llama|nemotron|deepseek|qwen|mistral|provider|api)\b/i;

function currentUserText(raw: string): string {
  const marker = "Pesan pengguna:";
  const idx = raw.lastIndexOf(marker);
  const base = idx >= 0 ? raw.slice(idx + marker.length) : raw;

  return base
    .split("\n")
    .filter((line) => !line.trimStart().startsWith(">"))
    .join("\n")
    .trim();
}

function isEnglishIdentityQuestion(text: string): boolean {
  const hasEnglish =
    /\b(?:who|what|where|which|are|you|your|from|using)\b/i.test(text);
  const hasIndonesian =
    /\b(?:lu|kamu|elo|apa|siapa|dari|mana|bre|bro|bang|kak|min)\b/i.test(text);
  return hasEnglish && !hasIndonesian;
}

export function detectDirectIdentityQuestion(raw: string): IdentityKind | null {
  const text = currentUserText(raw);
  if (!text || TECHNICAL_BLOCK.test(text)) return null;

  const cleaned = text
    .toLowerCase()
    .replace(/[?!.,]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (
    /^(?:where\s+(?:are\s+)?(?:u|you)\s+from|where\s+r\s+u\s+from|(?:lu|kamu|elo)\s+dari\s+mana)(?:\s+(?:sih|ya|bre|bro|bang|kak|min))?$/.test(
      cleaned,
    )
  ) {
    return "origin";
  }

  if (
    /^(?:(?:lu|kamu|elo|you)\s+(?:ai\s+)?model\s+apa|(?:what|which)\s+(?:ai\s+)?model\s+(?:are\s+)?(?:u|you)(?:\s+using)?)(?:\s+(?:sih|ya|bre|bro|bang|kak|min))?$/.test(
      cleaned,
    )
  ) {
    return "runtime_model";
  }

  if (
    /^(?:(?:lu|kamu|elo|you)\s+(?:ini\s+)?siapa|siapa\s+(?:lu|kamu|elo|you)|who\s+(?:are\s+)?(?:u|you))(?:\s+(?:sih|ya|bre|bro|bang|kak|min))?$/.test(
      cleaned,
    )
  ) {
    return "who";
  }

  return null;
}

export function buildIdentityAnswer(
  kind: IdentityKind,
  raw: string,
  activeModel: string,
): string {
  const text = currentUserText(raw);
  const english = isEnglishIdentityQuestion(text);

  if (kind === "origin") {
    return english
      ? "I'm RensChat, the AI assistant in this app. I don't have a verified public country or manufacturer claim beyond the product information available here."
      : "Aku RensChat, asisten AI di aplikasi ini. Aku tidak punya klaim negara asal atau pembuat publik yang terverifikasi selain informasi produk yang tersedia di sini.";
  }

  if (kind === "runtime_model") {
    return english
      ? `I'm RensChat. The product label is ${AI_MODEL_NAME}; for this turn, the active runtime model is ${activeModel}.`
      : `Aku RensChat. Label produknya ${AI_MODEL_NAME}; untuk giliran ini model runtime yang aktif adalah ${activeModel}.`;
  }

  return english
    ? "I'm RensChat, the AI assistant in this app."
    : "Aku RensChat, asisten AI di aplikasi ini.";
}
