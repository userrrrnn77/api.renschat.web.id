function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

export const uploadQuotaConfig = {
  defaultLimitBytes: positiveIntFromEnv(
    "UPLOAD_QUOTA_BYTES",
    2 * 1024 * 1024 * 1024,
  ),
  reservationTtlMs:
    positiveIntFromEnv("UPLOAD_RESERVATION_TTL_SEC", 15 * 60) * 1000,
  pendingRetentionMs:
    positiveIntFromEnv("UPLOAD_PENDING_RETENTION_SEC", 60 * 60) * 1000,
};
