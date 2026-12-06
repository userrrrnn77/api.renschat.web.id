// src/services/tools/webScrapeAddressPolicy.ts
//
// Kebijakan alamat publik terpadu untuk web_scrape: URL awal, redirect,
// dan (bila render kelak diimplementasikan dengan pinning) resource render.
// Fast path memakai resolvePublicAddress untuk DNS pinning; render path
// saat ini fail-closed karena tidak bisa menjamin tujuan koneksi aktual.
import dns from "node:dns/promises";

export type DnsResolver = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

export const defaultDnsResolver: DnsResolver = (hostname) =>
  dns.lookup(hostname, { all: true });

/**
 * True untuk alamat IPv4/IPv6 yang tidak boleh dihubungi (loopback,
 * private, link-local, ULA, dsb). Dipakai oleh fast path (DNS pinning)
 * dan sebagai dasar kebijakan alamat render.
 */
export function isPrivateIp(ip: string): boolean {
  if (ip.includes(":")) {
    // IPv6 check
    if (ip === "::1" || ip === "0:0:0:0:0:0:0:1") return true;
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // fc00::/7
    if (
      ip.startsWith("fe8") ||
      ip.startsWith("fe9") ||
      ip.startsWith("fea") ||
      ip.startsWith("feb")
    )
      return true; // fe80::/10
    if (ip.startsWith("::ffff:")) {
      return isPrivateIp(ip.replace("::ffff:", ""));
    }
    return false;
  }

  const parts = ip.split(".").map(Number);
  if (parts.length !== 4) return true;
  const [a, b] = parts;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 0) return true;
  return false;
}

/**
 * Validasi URL untuk scraping: protokol, port, dan kredensial.
 * `allowPrivate` adalah trust boundary eksplisit untuk test server /
 * target internal yang sudah disetujui (port non-standar diizinkan).
 */
export function validateScrapeUrl(url: URL, allowPrivate: boolean): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("SSRF_BLOCKED: Skema URL tidak didukung");
  }
  if (
    !allowPrivate &&
    url.port !== "" &&
    url.port !== "80" &&
    url.port !== "443"
  ) {
    throw new Error("SSRF_BLOCKED: Port tidak didukung");
  }
  if (url.username || url.password) {
    throw new Error("SSRF_BLOCKED: URL tidak boleh mengandung kredensial");
  }
}

/**
 * Resolve hostname ke satu alamat publik pertama. Melempar
 * CONTENT_UNAVAILABLE bila DNS gagal, dan SSRF_BLOCKED bila semua
 * alamat non-publik (tanpa allowPrivate). Hasil alamat inilah yang
 * dipakai untuk koneksi (DNS pinning) pada fast path.
 */
export async function resolvePublicAddress(
  hostname: string,
  resolver: DnsResolver = defaultDnsResolver,
  allowPrivate = false,
): Promise<string> {
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await resolver(hostname);
  } catch {
    throw new Error("CONTENT_UNAVAILABLE: Gagal resolve DNS");
  }
  for (const addr of addresses) {
    if (allowPrivate || !isPrivateIp(addr.address)) {
      return addr.address;
    }
  }
  throw new Error("SSRF_BLOCKED: IP privat/loopback terdeteksi");
}
