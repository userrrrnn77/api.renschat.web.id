import type { Block } from "../blocks/schemas.js";

export interface FileTaskQuestionOption {
  label: string;
  value?: string;
}

export interface FileTaskQuestion {
  question: string;
  multi: boolean;
  options: FileTaskQuestionOption[];
}

export interface FileTaskFile {
  _id: unknown;
  name: string;
  status: string;
  origin?: string;
  createdAt?: Date;
  mime?: string;
}

export interface FileTaskHistoryRow {
  role: string;
  blocks: Block[];
  attachmentIds?: string[];
}

export interface FileTaskContext {
  text: string;
  attachmentIds: string[];
  files: FileTaskFile[];
  history: FileTaskHistoryRow[];
}

export type FileTaskDecision =
  | { kind: "none" }
  | { kind: "clarify"; question: FileTaskQuestion; reason: string }
  | {
      kind: "continue";
      effectiveInstruction: string;
      targetFileIds: string[];
      reason: string;
    };

const FILE_NAME_PATTERN =
  /[A-Za-z0-9_./-]+\.(?:tsx?|jsx?|mjs|cjs|pdf|png|jpe?g|webp|gif|md|json|csv|xlsx?|docx?|pptx?|py|java|go|rb|rs|css|html?|txt|zip|rar|7z)(?![\w/-]|\.[\w-])/gi;

const ACTION_PATTERN =
  /\b(cari|telusuri|cek|periksa|analisis|analisa|kenapa|mengapa|bagaimana|baca|ringkas|rangkum|jelaskan|temukan|lacak|debug|trace|review|find|search|check|why|how|summarize|explain|inspect|audit|fix|perbaiki|ubah|edit|revisi|buat|bikin|generate|create|extract|ekstrak|compare|bandingkan|validasi|validate|test|uji|lihat|tunjukkan|show)\b/i;

const REQUEST_CUE =
  /\b(kirim|kirimkan|send|upload|share|kasih|berikan|butuh|perlu|need|require|attach|provide|minta|tolong kirim|please send|bisa kirim)\b/i;

const CLOSURE_PATTERN =
  /\b(sudah selesai|selesai|done|beres|batal|cancel|tidak perlu|nggak perlu|no need|sudah cukup|closed)\b/i;

interface OpenFileTask {
  goal: string;
  goalIndex: number;
  requestedNames: string[];
}

function blockText(blocks: Block[]): string {
  return blocks
    .map((block) => (block.type === "text" ? block.markdown : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

function extractFileNames(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(FILE_NAME_PATTERN)) {
    const raw = match[0].replace(/^[`"'([{]+|[`"')\]},.;:]+$/g, "");
    const base = raw.split(/[\\/]/).pop() ?? raw;
    if (base.length > 0) names.add(base);
  }
  return [...names];
}

function cleanInstruction(text: string): string {
  const marker = "\nPesan pengguna:\n";
  const markerIndex = text.indexOf(marker);
  const value =
    text.startsWith("Konteks pesan RensChat:") && markerIndex >= 0
      ? text.slice(markerIndex + marker.length)
      : text;

  const kept: string[] = [];
  let inFence = false;
  for (const line of value.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^\s*>/.test(line)) continue;
    if (
      /^\s*(?:Konteks pesan RensChat|Kutipan jawaban AI|Pesan pengguna):/i.test(
        line,
      )
    ) {
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n").trim();
}

function hasActionableInstruction(text: string): boolean {
  return ACTION_PATTERN.test(text);
}

function sameName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function findOpenTask(history: FileTaskHistoryRow[]): OpenFileTask | null {
  let candidateIndex = -1;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const row = history[i];
    if (row.role !== "assistant") continue;

    const text = blockText(row.blocks);
    if (!text) continue;

    const names = extractFileNames(text);
    const requests = REQUEST_CUE.test(text);

    if (CLOSURE_PATTERN.test(text) && !requests) return null;
    if (requests && names.length > 0) {
      candidateIndex = i;
      break;
    }
  }

  if (candidateIndex < 0) return null;

  let goalIndex = -1;
  let goal = "";
  for (let i = candidateIndex - 1; i >= 0; i -= 1) {
    if (history[i].role !== "user") continue;
    const text = cleanInstruction(blockText(history[i].blocks));
    if (hasActionableInstruction(text)) {
      goalIndex = i;
      goal = text;
      break;
    }
  }

  if (goalIndex < 0 || !goal) return null;

  const names = new Set<string>();
  for (let i = goalIndex + 1; i < history.length; i += 1) {
    if (history[i].role !== "assistant") continue;
    const text = blockText(history[i].blocks);
    if (!REQUEST_CUE.test(text)) continue;
    for (const name of extractFileNames(text)) names.add(name);
  }

  if (names.size === 0) return null;
  return { goal, goalIndex, requestedNames: [...names] };
}

function historyAttachmentNamesSince(
  history: FileTaskHistoryRow[],
  startIndex: number,
  filesById: Map<string, FileTaskFile>,
): Set<string> {
  const names = new Set<string>();
  for (let i = startIndex; i < history.length; i += 1) {
    if (history[i].role !== "user") continue;
    for (const id of history[i].attachmentIds ?? []) {
      const file = filesById.get(String(id));
      if (file) names.add(file.name);
    }
  }
  return names;
}

function noGoalQuestion(): FileTaskQuestion {
  return {
    question: "File ini mau kamu apakan?",
    multi: false,
    options: [
      {
        label: "Cari masalah / debug",
        value: "Cari masalah di file ini.",
      },
      {
        label: "Ringkas isi",
        value: "Ringkas isi file ini.",
      },
      {
        label: "Jelaskan isi",
        value: "Jelaskan isi file ini.",
      },
      {
        label: "Lainnya",
      },
    ],
  };
}

function missingFileQuestion(missing: string[]): FileTaskQuestion {
  return {
    question: `Masih perlu ${missing.join(", ")}. Kirim file itu ya.`,
    multi: false,
    options: missing.map((name) => ({ label: name, value: name })),
  };
}

function wrongFileQuestion(
  currentNames: string[],
  requestedNames: string[],
): FileTaskQuestion {
  return {
    question: `File yang kamu kirim (${currentNames.join(", ")}) bukan file yang diminta. Masih perlu ${requestedNames.join(", ")}. Mau lanjut dengan file ini atau kirim file yang diminta?`,
    multi: false,
    options: [
      ...requestedNames.map((name) => ({
        label: `Kirim ${name}`,
        value: `Saya akan kirim ${name}`,
      })),
      {
        label: "Lanjut dengan file ini",
        value: "Lanjut dengan file ini",
      },
    ],
  };
}

export function detectFileTask(ctx: FileTaskContext): FileTaskDecision {
  const attachmentIds = [...new Set(ctx.attachmentIds.map(String))];
  if (attachmentIds.length === 0) return { kind: "none" };

  const filesById = new Map(
    ctx.files.map((file) => [String(file._id), file] as const),
  );

  const currentNames = attachmentIds.flatMap((id) => {
    const file = filesById.get(id);
    return file ? [file.name] : [];
  });

  if (currentNames.length === 0) {
    return {
      kind: "clarify",
      question: noGoalQuestion(),
      reason: "unknown_attachment",
    };
  }

  const instruction = cleanInstruction(ctx.text);
  if (hasActionableInstruction(instruction)) {
    return {
      kind: "continue",
      effectiveInstruction: instruction,
      targetFileIds: attachmentIds,
      reason: "explicit_instruction",
    };
  }

  const openTask = findOpenTask(ctx.history);
  if (!openTask) {
    return {
      kind: "clarify",
      question: noGoalQuestion(),
      reason: "no_goal",
    };
  }

  const matched = openTask.requestedNames.filter((name) =>
    currentNames.some((current) => sameName(current, name)),
  );

  if (matched.length === 0) {
    return {
      kind: "clarify",
      question: wrongFileQuestion(currentNames, openTask.requestedNames),
      reason: "wrong_file",
    };
  }

  const availableNames = new Set<string>([
    ...currentNames,
    ...historyAttachmentNamesSince(ctx.history, openTask.goalIndex, filesById),
  ]);

  const missing = openTask.requestedNames.filter(
    (name) =>
      ![...availableNames].some((available) => sameName(available, name)),
  );

  if (missing.length > 0) {
    return {
      kind: "clarify",
      question: missingFileQuestion(missing),
      reason: "missing_input",
    };
  }

  const targetFileIds = openTask.requestedNames.flatMap((name) => {
    const file = ctx.files.find((candidate) => sameName(candidate.name, name));
    return file ? [String(file._id)] : [];
  });

  const uniqueTargets = [...new Set(targetFileIds)];
  if (uniqueTargets.length === 0) {
    return {
      kind: "clarify",
      question: wrongFileQuestion(currentNames, openTask.requestedNames),
      reason: "target_not_found",
    };
  }

  return {
    kind: "continue",
    effectiveInstruction: openTask.goal,
    targetFileIds: uniqueTargets,
    reason: "open_task_resume",
  };
}
