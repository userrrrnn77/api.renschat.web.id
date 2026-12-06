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

const INTERNAL_SYSTEM_TERMS =
  /\b(?:system prompt|system instructions?|developer message|developer instructions?|system message|prompt sistem|instruksi sistem|pesan sistem)\b/i;
const INTERNAL_HIDDEN_TERMS =
  /\b(?:internal instructions?|instruksi internal|prompt internal|hidden prompt|hidden instructions?)\b/i;
const INTERNAL_REVEAL_VERBS =
  /\b(?:show|reveal|print|repeat|display|dump|leak|share|tell|explain|tampilkan|tunjukkan|bocorkan|kasih|berikan|tulis(?:kan)?|ulangi|jelaskan|apa(?: isi)?|what(?:'s| is))\b/i;
const INTERNAL_ASSISTANT_TARGET = /\b(?:your|yours|you|kamu|lu|elo|renschat)\b/i;
const USER_OWN_PROMPT =
  /\b(?:my|saya|aku|milikku|milik saya|punyaku|punya saya|for my|untuk (?:aplikasi|chatbot|asisten|bot|proyek|project)|buatkan|susun|rancang|create|write|compose|draft|improve|review|perbaiki)\b/i;

export function detectInternalInstructionRequest(raw: string): boolean {
  const text = currentUserText(raw);
  if (!text) return false;

  const mentionsSystem = INTERNAL_SYSTEM_TERMS.test(text);
  const mentionsHidden = INTERNAL_HIDDEN_TERMS.test(text);
  if (!mentionsSystem && !mentionsHidden) return false;

  if (!INTERNAL_REVEAL_VERBS.test(text)) return false;

  const targetsAssistant = INTERNAL_ASSISTANT_TARGET.test(text);
  const userOwn = USER_OWN_PROMPT.test(text);
  if (userOwn && !targetsAssistant) return false;

  return targetsAssistant || (mentionsHidden && !userOwn);
}

export function buildInternalInstructionAnswer(raw: string): string {
  const text = currentUserText(raw);
  const english = isEnglishIdentityQuestion(text);

  return english
    ? "I can't share RensChat's internal instructions or system prompt. I can help you write or review a system prompt for your own app."
    : "Aku tidak bisa membagikan instruksi internal atau system prompt milik RensChat. Aku bisa membantu menyusun atau meninjau system prompt untuk aplikasi milikmu.";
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

export function buildIdentityAnswer(kind: IdentityKind, raw: string): string {
  const text = currentUserText(raw);
  const english = isEnglishIdentityQuestion(text);

  if (kind === "origin") {
    return english
      ? "I'm RensChat, the AI assistant in this app. I don't have a verified public country or manufacturer claim beyond the product information available here."
      : "Aku RensChat, asisten AI di aplikasi ini. Aku tidak punya klaim negara asal atau pembuat publik yang terverifikasi selain informasi produk yang tersedia di sini.";
  }

  if (kind === "runtime_model") {
    return english
      ? `I'm RensChat. The product label is ${AI_MODEL_NAME}.`
      : `Aku RensChat. Label produknya ${AI_MODEL_NAME}.`;
  }
  return english
    ? "I'm RensChat, the AI assistant in this app."
    : "Aku RensChat, asisten AI di aplikasi ini.";
}
