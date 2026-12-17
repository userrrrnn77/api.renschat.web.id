// src/services/chat/imageIntent.ts

/**
 * Phase 1 — deteksi permintaan membuat gambar baru.
 *
 * Kata "gambar" saja tidak cukup. Fungsi ini membedakan:
 *   - permintaan gambar baru  ("oke gambar cewe asia", "draw a cat"),
 *   - pertanyaan kemampuan    ("bisa bikin gambar?"),
 *   - pertanyaan gambar lama  ("jelasin gambar tadi"),
 *   - instruksi edit gambar   ("edit gambar tadi jadi biru"),
 *   - diskusi teknis marker/fileId literal.
 *
 * Hanya kategori pertama yang boleh memicu `generate_image`.
 */
const FILLER_PREFIX =
  /^(?:(?:oke|ok|okay|okeh|sip|gas|yuk|ayo|ayok|yaudah|yowes|yowis|udah|sudah|deh|nah|bre|bro|bree|bang|kak|mas|mbak|please|plis|tolong|tulung|coba|bantu|eh|halo|hi|hey|hello)[, ]+)+/u;

const IMAGE_NOUN =
  /\b(?:gambar|foto|image|picture|photo|ilustrasi|illustration|potret|portrait|lukisan|painting|drawing|sketsa|sketch|artwork|render)\b/iu;

const DEMONSTRATIVE =
  /^(?:tadi|itu|ini|tersebut|sebelumnya|kemarin|barusan|sini|sana|yang|td|tdi)\b/iu;

const NON_IMAGE_OBJECT =
  /^(?:bikin|buat|bikinin|buatin|hasilkan|generate|create|make|draw|render|design)\s+(?:(?:me|us)\s+)?(?:(?:an?|the|my|some)\s+)?(?:kode|code|file|pdf|dokumen|document|script|program|fungsi|function|aplikasi|app|website|web|puisi|poem|cerita|story|esai|essay|artikel|article|ringkasan|summary|laporan|report|list|daftar|tabel|table|chart|graph|grafik|spreadsheet|slide|presentasi|presentation)\b/iu;

export function isNewImageRequestPrompt(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase().replace(FILLER_PREFIX, "");

  // 1. Pertanyaan kemampuan — bukan permintaan.
  if (
    /^(?:(?:apa(?:kah)?|emang)\s+)?(?:(?:lu|lo|kamu|renschat|you|kau)\s+)?bisa(?:\s+(?:nggak|gak|ga|tidak))?(?:\s+(?:bikin|buat|bikinin|buatin|generate|draw|create|make))?(?:\s+(?:gambar|foto|image|picture|ilustrasi|drawing|photo))?(?:\s+(?:nggak|gak|ga))?\s*\?*$/iu.test(
      lower,
    )
  ) {
    return false;
  }
  if (
    /^(?:can|could|would|are|do|will)\s+(?:you|u)\s+(?:actually\s+|really\s+)?(?:draw|create|generate|make|paint|produce|design)\s*(?:(?:an?|some|any)\s+)?(?:(?:images?|pictures?|photos?|drawings?|illustrations?|art|artwork|visuals?)\s*)?\?*$/iu.test(
      lower,
    )
  ) {
    return false;
  }

  // 2. Pertanyaan / penjelasan gambar lama — bukan permintaan.
  if (
    /\b(?:jelas(?:in|kan)|explain|describe|deskripsi(?:kan)?|terangkan|apa\s+(?:itu|maksud(?:nya)?)|what\s+(?:is|does|was|are))\b/iu.test(
      lower,
    ) &&
    IMAGE_NOUN.test(lower)
  ) {
    return false;
  }

  // 3. Instruksi edit gambar lama — bukan pembuatan baru.
  if (
    /^(?:(?:tolong|coba|bantu|please|bre|bro)[, ]+)*(?:edit|ubah|ganti|hapus|hilangkan|crop|potong|change|remove|replace|recolor|recolour)\b/iu.test(
      lower,
    ) &&
    /\b(?:gambar|foto|image|photo|picture|logo|background|latar)\b/iu.test(
      lower,
    )
  ) {
    return false;
  }

  // 4. Diskusi teknis literal marker/fileId — bukan permintaan.
  if (/\bmarker\b/iu.test(lower) || /\bfileId\b/iu.test(lower)) {
    if (
      !/^(?:(?:tolong|coba|bantu|please|bre|bro|oke|ok)[, ]+)*(?:bikin|buat|generate|create|draw|gambar(?:in|kan)?|lukis)\s+(?:gambar|foto|image|picture|ilustrasi|potret|portrait|lukisan|painting|drawing)\b/iu.test(
        lower,
      )
    ) {
      return false;
    }
  }

  // 5. Pola permintaan membuat gambar baru.
  const stripped = lower.replace(
    /^(?:(?:(?:lu|lo|kamu|renschat|kau)\s+)?bisa(?:\s+(?:nggak|gak|ga|tidak))?|(?:can|could|would|will)\s+(?:you|u)(?:\s+please)?)\s+/iu,
    "",
  );
  // Objek utama menentukan aksi, meski sumbernya sebuah gambar.
  if (NON_IMAGE_OBJECT.test(stripped)) return false;

  // 5a. Bahasa Inggris: "draw a cat", "generate an image of ...".
  if (
    /^(?:please\s+)?(?:draw|paint|render|illustrate|sketch)\s+(?:me\s+|us\s+)?(?:an?\s+|the\s+|my\s+|some\s+)?\S+/iu.test(
      stripped,
    ) ||
    /^(?:please\s+)?(?:create|generate|make|produce|design)\s+(?:me\s+|us\s+)?(?:an?\s+|the\s+|some\s+)?(?:\w+\s+){0,3}(?:image|picture|photo|drawing|illustration|artwork|portrait|painting|sketch)\b/iu.test(
      stripped,
    )
  ) {
    return true;
  }
  // "can you draw a cat?" — pertanyaan yang menyebut objek spesifik.
  if (
    /^(?:can|could|would|will)\s+(?:you|u)\s+(?:please\s+)?(?:draw|create|generate|make|paint|produce|design)\s+(?:me\s+|us\s+)?(?:an?\s+|the\s+|my\s+|some\s+)?\S+/iu.test(
      lower,
    )
  ) {
    return true;
  }

  // 5b. Bahasa Indonesia imperatif: "gambar cewe asia", "foto kucing".
  const leading = stripped.split(/\s+/, 2);
  if (leading.length === 2) {
    const [verb, object] = leading as [string, string];
    if (
      /^(?:gambar(?:in|kan)?|foto(?:kan)?|lukis(?:kan)?|ilustrasi(?:kan)?|potret)$/iu.test(
        verb,
      ) &&
      !DEMONSTRATIVE.test(object)
    ) {
      return true;
    }
  }

  // 5c. "bikin/buat/generate X" dengan objek gambar eksplisit.
  if (
    /^(?:bikin|buat|bikinin|buatin|hasilkan|generate|create)\s+/iu.test(
      stripped,
    )
  ) {
    if (IMAGE_NOUN.test(stripped)) return true;
  }

  return false;
}
