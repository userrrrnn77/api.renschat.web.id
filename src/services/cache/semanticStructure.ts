export type Language = "en" | "id" | "unknown";

export type QuestionType =
  | "who"
  | "what"
  | "when"
  | "where"
  | "why"
  | "how"
  | "which"
  | "yesno"
  | "imperative"
  | "declarative";

export interface QueryStructure {
  language: Language;
  questionType: QuestionType;
  negationSet: string[];
  numberSet: string[];
  dateSet: string[];
  timeSensitive: boolean;
}

const EN_STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "is",
  "are",
  "was",
  "were",
  "to",
  "of",
  "in",
  "on",
  "for",
  "and",
  "or",
  "that",
  "this",
  "with",
  "as",
  "at",
  "by",
  "from",
]);

const ID_STOPWORDS = new Set([
  "yang",
  "dan",
  "di",
  "ke",
  "dari",
  "itu",
  "ini",
  "adalah",
  "untuk",
  "dengan",
  "pada",
  "atau",
  "juga",
  "akan",
  "sedang",
  "bisa",
  "dapat",
  "tidak",
  "sudah",
  "belum",
]);

function detectLanguage(lower: string): Language {
  const tokens = lower.split(/\s+/).filter(Boolean);
  let en = 0;
  let id = 0;
  for (const t of tokens) {
    if (EN_STOPWORDS.has(t)) en += 1;
    else if (ID_STOPWORDS.has(t)) id += 1;
  }
  if (en === 0 && id === 0) return "unknown";
  return en >= id ? "en" : "id";
}

const EN_QUESTION_MAP: Array<[RegExp, QuestionType]> = [
  [/^who\b/, "who"],
  [/^whom\b/, "who"],
  [/^whose\b/, "who"],
  [/^what\b/, "what"],
  [/^when\b/, "when"],
  [/^where\b/, "where"],
  [/^why\b/, "why"],
  [/^how\b/, "how"],
  [/^which\b/, "which"],
  [
    /^(?:is|are|was|were|does|do|did|can|could|should|would|will|has|have|had)\b/,
    "yesno",
  ],
];

const ID_QUESTION_MAP: Array<[RegExp, QuestionType]> = [
  [/^siapa\b/, "who"],
  [/^apa(?:kah)?\b/, "what"],
  [/^kapan\b/, "when"],
  [/^(?:di\s*mana|dimana)\b/, "where"],
  [/^(?:mengapa|kenapa|knp)\b/, "why"],
  [/^(?:bagaimana|gimana|gmn)\b/, "how"],
  [/^berapa\b/, "what"],
  [/^(?:apakah|bisakah|dapatkah|maukah)\b/, "yesno"],
  [/^(?:yang\s+mana|mana)\b/, "which"],
];

const POLITE_PREFIX = /^(?:tolong|please|coba)\s+/;
const EXPLAIN_PREFIX =
  /^(?:jelaskan|terangkan|uraikan|explain|define|definisikan|describe|deskripsikan|tell\s+me\s+about|ceritakan\s+tentang)\s+(?:me\s+)?/;

function stripPoliteness(lower: string): string {
  return lower.replace(POLITE_PREFIX, "").trim();
}

function detectQuestionType(lower: string): QuestionType {
  const politeless = stripPoliteness(lower);
  const s = politeless.replace(EXPLAIN_PREFIX, "").trim();

  for (const [p, t] of EN_QUESTION_MAP) if (p.test(s)) return t;
  for (const [p, t] of ID_QUESTION_MAP) if (p.test(s)) return t;
  if (/^(?:bantu|help)\b/.test(politeless)) return "imperative";
  return "declarative";
}

const NEGATION_PATTERNS: RegExp[] = [
  /\bnot\b/g,
  /\bno\b/g,
  /\bnever\b/g,
  /\bnone\b/g,
  /\bnobody\b/g,
  /\bnothing\b/g,
  /\bneither\b/g,
  /\bnor\b/g,
  /\bwithout\b/g,
  /\bdon['’]?t\b/g,
  /\bdoesn['’]?t\b/g,
  /\bdidn['’]?t\b/g,
  /\bisn['’]?t\b/g,
  /\baren['’]?t\b/g,
  /\bwasn['’]?t\b/g,
  /\bweren['’]?t\b/g,
  /\bwon['’]?t\b/g,
  /\bwouldn['’]?t\b/g,
  /\bcan['’]?t\b/g,
  /\bcannot\b/g,
  /\bshouldn['’]?t\b/g,
  /\btanpa\b/g,
  /\bbukan\b/g,
  /\btidak\b/g,
  /\btdk\b/g,
  /\bjangan\b/g,
  /\benggak\b/g,
  /\bnggak\b/g,
  /\bgak\b/g,
];

const NUMBER_PATTERN = /(?<!\w)(\d+(?:[.,]\d+)?)(?!\w)/g;

const MONTH_NAMES = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
  "januari",
  "februari",
  "maret",
  "mei",
  "juni",
  "juli",
  "agustus",
  "oktober",
  "desember",
];

const DATE_PATTERNS: RegExp[] = [
  /\b\d{4}-\d{2}-\d{2}\b/g,
  /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g,
  /\b\d{1,2}-\d{1,2}-\d{2,4}\b/g,
  /\b(?:18|19|20|21)\d{2}\b/g,
  new RegExp(`\\b(?:${MONTH_NAMES.join("|")})\\b`, "gi"),
  /\bq[1-4]\b/gi,
];

const TIME_SENSITIVE_REGEX =
  /\b(?:today|yesterday|tomorrow|now|currently|current|recent|recently|latest|this\s+week|this\s+month|this\s+year|last\s+week|last\s+month|last\s+year|next\s+week|next\s+month|next\s+year|hari\s+ini|kemarin|besok|sekarang|saat\s+ini|terbaru|terkini|minggu\s+lalu|bulan\s+lalu|tahun\s+lalu|minggu\s+ini|bulan\s+ini|tahun\s+ini|minggu\s+depan|bulan\s+depan|tahun\s+depan)\b/i;

function extractNegation(lower: string): string[] {
  const found = new Set<string>();
  for (const p of NEGATION_PATTERNS) {
    p.lastIndex = 0;
    for (const m of lower.matchAll(p)) found.add(m[0]);
  }
  return [...found].sort();
}

function extractNumbers(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(NUMBER_PATTERN)) found.add(m[1] as string);
  return [...found].sort();
}

function extractDates(text: string): string[] {
  const found = new Set<string>();
  for (const p of DATE_PATTERNS) {
    p.lastIndex = 0;
    for (const m of text.matchAll(p)) found.add((m[0] as string).toLowerCase());
  }
  return [...found].sort();
}

export function extractStructure(prompt: string): QueryStructure {
  const lower = prompt.toLowerCase().trim();
  return {
    language: detectLanguage(lower),
    questionType: detectQuestionType(lower),
    negationSet: extractNegation(lower),
    numberSet: extractNumbers(prompt),
    dateSet: extractDates(prompt),
    timeSensitive: TIME_SENSITIVE_REGEX.test(prompt),
  };
}

function sameStrings(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function structuresMatch(a: QueryStructure, b: QueryStructure): boolean {
  if (a.language !== b.language) return false;
  if (a.questionType !== b.questionType) return false;
  if (a.timeSensitive !== b.timeSensitive) return false;
  if (!sameStrings(a.negationSet, b.negationSet)) return false;
  if (!sameStrings(a.numberSet, b.numberSet)) return false;
  if (!sameStrings(a.dateSet, b.dateSet)) return false;
  return true;
}

const IMPERATIVE_ACTION =
  /^(?:buat(?:kan|in)?|bikin(?:kan|in)?|generate|create|write|tulis|hapus|delete|edit|ubah|ganti|remove|update|fix|refactor|run|execute|jalankan|kirim|send|post|upload|download)\b/;

const EXPLAIN_VERBS =
  /^(?:jelaskan|terangkan|uraikan|explain|define|definisikan|describe|deskripsikan|tell\s+me\s+about|ceritakan\s+tentang)\b/;

export function isInformational(prompt: string): boolean {
  const lower = prompt.toLowerCase().trim();
  if (lower.length < 8 || lower.length > 500) return false;

  const s = stripPoliteness(lower);

  if (IMPERATIVE_ACTION.test(s)) return false;

  for (const [p] of EN_QUESTION_MAP) if (p.test(s)) return true;
  for (const [p] of ID_QUESTION_MAP) if (p.test(s)) return true;
  if (EXPLAIN_VERBS.test(s)) return true;

  return false;
}
