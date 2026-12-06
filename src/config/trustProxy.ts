export type TrustProxySetting = boolean | number | string | string[];

export function parseTrustProxy(value: string): TrustProxySetting {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "false") return false;
  if (trimmed.toLowerCase() === "true") return true;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}
