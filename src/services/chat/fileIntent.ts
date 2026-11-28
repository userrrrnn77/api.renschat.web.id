export type FileAction = "create_file" | "present_files" | "generate_pdf" | "place_image_in_pdf";

function readInstruction(rawText: string): string {
  // Format dari encoder paste/reply RensChat. Hanya baca instruksi user,
  // supaya kata "create_file" di dalam kode yang ditempel tidak memicu tool.
  let instruction = rawText;

  if (rawText.startsWith("Konteks pesan RensChat:\n")) {
    const marker = "\nPesan pengguna:\n";
    const index = rawText.indexOf(marker);
    if (index !== -1) instruction = rawText.slice(index + marker.length);
  }

  const text = instruction.trim();

  // Batasi ke perintah langsung. Pertanyaan seperti
  // "kenapa app.tsx gagal dibuat?" tetap masuk chat biasa.
  return text.replace(
    /^(?:(?:oke|ok|nah|bre|please|tolong|coba|lu|kamu|bisa|bantu|gw minta)[\s,]+)+/i,
    "",
  );
}

export function detectTerminalIntent(
  rawText: string,
  commandNames: readonly string[],
): string | undefined {
  const instruction = readInstruction(rawText);

  const match =
    /^(?:jalankan|jalanin|eksekusi|run|execute)\s+(?:(?:tool|command|perintah)\s+)?`?([a-z][a-z0-9_]*)`?(?=$|[\s,:.!?])/i.exec(
      instruction,
    );

  const name = match?.[1]?.toLowerCase();
  if (!name) return undefined;

  return name === "run_command" || commandNames.includes(name)
    ? name
    : undefined;
}

export function detectFileAction(rawText: string): FileAction | undefined {
  const command = readInstruction(rawText);

  const createVerb =
    /^(?:bikin(?:kan|in)?|buat(?:kan|in)?|create|generate)\b/i.exec(command);

  const wantsPresent =
    /^(?:present(?:asikan)?|tampil(?:kan|in)|tunjuk(?:kan|in)|kirim\s+(?:ulang|lagi)|show|resend)\b/i.test(
      command,
    );

  const hasFilename = /[\w-]+\.[a-z][a-z0-9]{0,9}\b/i.test(command);
  const mentionsFile = /\b(?:files?(?:nya)?|berkas(?:nya)?)\b/i.test(command);

  if (createVerb) {
    const requestedOutput = command.slice(createVerb[0].length);

    // Cocok untuk "buatkan aku file PDF", "bikinkan dummy PDF",
    // "buat laporan PDF", dan "buat invoice.pdf".
    const asksForPdf =
      /^[\s,:]+(?:(?:aku|saya|gw|gue|kami|a|an|me|sebuah|satu|contoh|dummy|sample|file|dokumen|document|laporan|report|draf|draft|template)\s+)*(?:pdf\b|[\w-]+\.pdf\b)/i.test(
        requestedOutput,
      );

    if (asksForPdf) return "generate_pdf";

    if (/\.(?:pdf|png|jpe?g|webp|mp4|webm)\b/i.test(command)) {
      return undefined;
    }

    if (hasFilename) return "create_file";
  }

  if (wantsPresent && (mentionsFile || hasFilename)) {
    return "present_files";
  }

  return undefined;
}

// ─── Fase 2: resolusi follow-up pendek ────────────────────────────────────
// Dipakai coordinator saat detectFileAction tidak match tapi user jelas
// merujuk file yang sudah ada / dijanjikan di percakapan.

export interface FollowUpFileContext {
  sessionFiles: Array<{
    id: string;
    name: string;
    mime: string;
    version: number;
  }>;
  presentedFiles: Array<{
    id: string;
    name: string;
    mime: string;
    version: number;
    messageIndex: number;
  }>;
  lastAssistantText?: string;
  attachmentIds?: string[];
}

export type FollowUpResolution =
  | { action: "present_files"; fileIds: string[]; reason: "resent" | "mana_bre" }
  | { action: "create_file"; suggestedName: string; reason: "not_sent" }
  | { action: "generate_pdf"; suggestedName: string; reason: "not_sent_pdf" }
  | { action: "clarify"; question: string };

const RESEND_VERB =
  /\bkirim\s+(?:ulang|lagi|balik)\b|\bresend\b|\bmana\s+(?:file|berkas|filenya|pdf|dokumennya)\b|\bmana\s+bre\b|\bbelum\s+(?:lu|kamu|gw|gue)?\s*kirim\b|\bbelum\s+ada\s+(?:file|pdf|dokumen)\b|\btampil(?:in|kan)\s+(?:lagi|dong)?\b|\bpresent(?:kan)?\s+(?:lagi|files?)\b|\btunjuk(?:in|kan)\s+lagi\b|\bshow\s+(?:me\s+)?(?:the\s+)?file\b/i;

const NEW_FILE_HINT =
  /\bbelum\b[^.]*\b(?:kirim|buat|bikin|jadi|ada)\b/i;

function inferPromisedFile(
  assistantText: string | undefined,
  userText: string,
): FollowUpResolution | undefined {
  const corpus = `${assistantText ?? ""}\n${userText}`;
  const explicitName = /([\w-]+\.(?:md|pdf|txt|html|csv|json))/i.exec(corpus)?.[1];

  const mentionsPdf =
    /\bpdf\b/i.test(corpus) ||
    /\.pdf\b/i.test(corpus) ||
    /\blaporan\b|\breport\b/i.test(corpus);

  const mentionsMd =
    /\bmarkdown\b|\b\.md\b|\bcatatan\b|\bnote\b/i.test(corpus);

  if (mentionsPdf) {
    return {
      action: "generate_pdf",
      suggestedName:
        explicitName && /\.pdf$/i.test(explicitName)
          ? explicitName
          : "dokumen.pdf",
      reason: "not_sent_pdf",
    };
  }

  if (mentionsMd || explicitName) {
    return {
      action: "create_file",
      suggestedName:
        explicitName && !/\.pdf$/i.test(explicitName)
          ? explicitName
          : "catatan.md",
      reason: "not_sent",
    };
  }

  return undefined;
}

export function resolveFileFollowUp(
  rawText: string,
  ctx: FollowUpFileContext,
): FollowUpResolution | undefined {
  const text = readInstruction(rawText);
  if (!text) return undefined;

  // (a) Eksplisit minta dikirim ulang / ditampilkan lagi.
  if (RESEND_VERB.test(text)) {
    const explicitName = /([\w-]+\.[a-z][a-z0-9]{0,9})/i.exec(text)?.[1];

    const baseCandidates = ctx.presentedFiles.length
      ? ctx.presentedFiles
      : ctx.sessionFiles.map((f) => ({ ...f, messageIndex: -1 }));

    if (baseCandidates.length === 0) {
      const promised = inferPromisedFile(ctx.lastAssistantText, text);
      if (promised) return promised;
      return {
        action: "clarify",
        question:
          "File mana yang kamu maksud? Aku belum punya file tersimpan di sesi ini.",
      };
    }

    const matched = explicitName
      ? baseCandidates.filter(
          (f) => f.name.toLowerCase() === explicitName.toLowerCase(),
        )
      : baseCandidates;

    if (matched.length === 0) {
      const promised = inferPromisedFile(ctx.lastAssistantText, text);
      if (promised) return promised;
      return {
        action: "clarify",
        question: `File “${explicitName}” tidak ada di sesi ini. Mau kubuatkan?`,
      };
    }

    if (matched.length === 1) {
      return {
        action: "present_files",
        fileIds: [matched[0].id],
        reason: "resent",
      };
    }

    // Beberapa kandidat. Pilih yang terakhir dipresentasikan (bila ada).
    const newestPresented = [...ctx.presentedFiles].sort(
      (a, b) => b.messageIndex - a.messageIndex,
    )[0];

    if (newestPresented && matched.some((m) => m.id === newestPresented.id)) {
      return {
        action: "present_files",
        fileIds: [newestPresented.id],
        reason: "resent",
      };
    }

    const names = matched.slice(0, 5).map((f) => f.name).join(", ");
    return {
      action: "clarify",
      question: `Ada beberapa file: ${names}. Yang mana yang kamu maksud?`,
    };
  }

  // (b) "Belum lu kirim" / keluhan file belum datang.
  if (NEW_FILE_HINT.test(text)) {
    const promised = inferPromisedFile(ctx.lastAssistantText, text);
    if (promised) return promised;

    if (ctx.presentedFiles.length > 0) {
      const newest = [...ctx.presentedFiles].sort(
        (a, b) => b.messageIndex - a.messageIndex,
      )[0];
      return {
        action: "present_files",
        fileIds: [newest.id],
        reason: "resent",
      };
    }

    if (ctx.sessionFiles.length === 1) {
      return {
        action: "present_files",
        fileIds: [ctx.sessionFiles[0].id],
        reason: "resent",
      };
    }

    return {
      action: "clarify",
      question:
        "File apa yang kamu maksud? Sebutkan nama atau jenis filenya (PDF/Markdown).",
    };
  }

  return undefined;
}
