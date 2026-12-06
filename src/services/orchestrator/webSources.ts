// src/services/orchestrator/webSources.ts
//
// Phase 10A — pure builder untuk daftar sumber web publik sebuah pesan.
// Tujuannya satu: memetakan `discovery` + hasil `runDeepResearch` menjadi
// daftar stabil yang bisa dipakai UI untuk sitasi, dedup, dan reload.
//
// Aturan:
// - status "read" wajib punya evidence (finalUrl, title).
// - status "failed"/"cancelled" memakai URL asal (belum tentu redirect).
// - status "found" dipakai saat source ditemukan tapi tidak sempat dibaca.
// - Hanya entri berstatus "read" yang boleh menjadi target sitasi [wN].
// - Entri divalidasi terhadap kebijakan URL publik. Yang gagal dibuang.
// - ID stabil dari discovery (w1, w2, …); tidak di-reuse ulang antar-run.
export type WebSourceStatus = "found" | "read" | "failed" | "cancelled";

export interface PublicWebSource {
  id: string;
  title: string;
  url: string;
  originalUrl: string;
  status: WebSourceStatus;
  provider?: string;
}

export interface BuildWebSourcesInput {
  /** Sumber yang ditemukan (dari provider atau eksplisit). */
  discovered: ReadonlyArray<{
    id: string;
    url: string;
    title?: string;
    provider?: string;
  }>;
  /** Hasil `runDeepResearch` — bisa kosong untuk abort/timeout dini. */
  results: ReadonlyArray<{
    id: string;
    status: "ok" | "failed" | "aborted";
    label: string;
  }>;
  /** Evidence — hanya untuk sumber yang terbaca. */
  evidence: ReadonlyArray<{
    id: string;
    finalUrl: string;
    title: string;
  }>;
  /** True bila run dihentikan user / deadline. */
  aborted: boolean;
  /** Validator URL publik (mis. isPublicHttpUrl di coordinator). */
  isPublicUrl: (url: string) => boolean;
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

export function buildPublicWebSources(
  input: BuildWebSourcesInput,
): PublicWebSource[] {
  const resultById = new Map<string, BuildWebSourcesInput["results"][number]>();
  for (const r of input.results) resultById.set(r.id, r);
  const evidenceById = new Map<
    string,
    BuildWebSourcesInput["evidence"][number]
  >();
  for (const e of input.evidence) evidenceById.set(e.id, e);

  const seen = new Set<string>();
  const out: PublicWebSource[] = [];

  for (const src of input.discovered) {
    if (seen.has(src.id)) continue;
    seen.add(src.id);

    const result = resultById.get(src.id);
    const meta = evidenceById.get(src.id);

    let status: WebSourceStatus;
    if (!result) {
      status = input.aborted ? "cancelled" : "found";
    } else if (result.status === "ok") {
      status = "read";
    } else if (result.status === "failed") {
      status = "failed";
    } else {
      status = "cancelled";
    }

    const originalUrl = src.url;
    const finalUrl =
      status === "read" && meta?.finalUrl ? meta.finalUrl : originalUrl;

    // Validasi URL publik: URL asal selalu; URL final wajib untuk "read".
    if (!input.isPublicUrl(originalUrl)) continue;
    if (status === "read" && !input.isPublicUrl(finalUrl)) continue;

    const title = meta?.title || src.title || safeHost(finalUrl);

    out.push({
      id: src.id,
      title,
      url: finalUrl,
      originalUrl,
      status,
      ...(src.provider ? { provider: src.provider } : {}),
    });
  }

  return out;
}
