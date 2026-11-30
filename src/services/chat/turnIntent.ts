// backend/src/services/chat/turnIntent.ts

/**
 * Deteksi niat turn berbasis teks. Modul murni (tanpa env/DB) agar bisa
 * dipakai bersama oleh contextBuilder dan harness.
 */

/** Niat "cek ulang" terhadap jawaban/lampiran turn sebelumnya. */
export function isRecheckIntent(text: string): boolean {
  const normalized = text.toLowerCase().trim();
  if (!normalized) return false;
  const patterns = [
    /\bcek\s+(?:ulang|lagi)\b/,
    /\bperiksa\s+(?:ulang|lagi|kembali)\b/,
    /\bre-?check\b/,
    /\bdouble[- ]?check\b/,
    /\bbaca\s+(?:lagi|ulang)\b/,
    /\bliat\s+(?:lagi|ulang)\b/,
    /\b(?:verify|check)\s+again\b/,
  ];
  return patterns.some((re) => re.test(normalized));
}

/** Koreksi atau tantangan terhadap jawaban/asumsi sebelumnya. */
export function isCorrectionIntent(text: string): boolean {
  const normalized = text.toLowerCase().trim();
  if (!normalized) return false;
  const patterns = [
    /\bmaksud(?:nya)?\s+(?:gw|gue|gua|gwe|saya|aku|ku)\b/,
    /\b(?:bukan|bkn)\s+(?:itu|yang itu|yang ini)\b/,
    /\b(?:salah|keliru)\b/,
    /\bhalu(?:sinasi)?\b/,
    /\b(?:i meant|i mean|that'?s wrong|you'?re wrong)\b/,
  ];
  return patterns.some((re) => re.test(normalized));
}
