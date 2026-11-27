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
