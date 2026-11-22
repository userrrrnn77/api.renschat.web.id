// src/services/tools/pdf.ts

import { z } from "zod";
import { registerTool, errorResult, okResult } from "./registry.js";
import { markdownToHtml, sanitize, wrapHtml } from "../pdf/template.js";
import { getPdfEngine } from "../pdf/engine.js";
import { saveGenerated, previewForMime } from "./saveGenerated.js";

const PdfText = z.string().trim().min(1);

const PdfTable = z.object({
  columns: z.array(PdfText).min(1).max(8),
  rows: z.array(z.array(z.string()).min(1).max(8)).min(1),
});

const PdfSection = z.object({
  heading: PdfText.optional(),
  paragraphs: z.array(PdfText).optional(),
  bullets: z.array(PdfText).optional(),
  table: PdfTable.optional(),
});

// Kontrak yang dilihat model untuk pembuatan PDF baru.
export const PdfDocumentSchema = z.object({
  filename: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(200),
  sections: z
    .array(PdfSection)
    .min(1)
    .describe(
      "Susun isi dokumen menjadi bagian. Satu paragraf per item. " +
        "Untuk data tabular, isi table.columns dan table.rows. " +
        "Setiap sel berisi teks biasa. Jumlah sel per baris harus sama dengan jumlah kolom. " +
        "Gunakan heading untuk nama bagian. Judul dokumen sudah ditampilkan otomatis.",
    ),
  present: z.boolean().optional(),
});

// Caller lama yang mengirim markdown atau HTML tetap bisa diproses.
const GeneratePdfSchema = z.union([
  PdfDocumentSchema,
  z
    .object({
      filename: z.string().min(1).max(200),
      title: z.string().max(200).optional(),
      markdown: z.string().optional(),
      html: z.string().optional(),
      present: z.boolean().optional(),
    })
    .strict(),
]);

function escapePdfText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderPdfDocument(doc: z.infer<typeof PdfDocumentSchema>): string {
  const parts = [`<h1>${escapePdfText(doc.title)}</h1>`];

  for (const section of doc.sections) {
    parts.push("<section>");

    if (section.heading) {
      parts.push(`<h2>${escapePdfText(section.heading)}</h2>`);
    }

    for (const paragraph of section.paragraphs ?? []) {
      parts.push(`<p>${escapePdfText(paragraph)}</p>`);
    }

    if (section.bullets?.length) {
      parts.push("<ul>");
      for (const bullet of section.bullets) {
        parts.push(`<li>${escapePdfText(bullet)}</li>`);
      }
      parts.push("</ul>");
    }

    if (section.table) {
      const { columns, rows } = section.table;

      parts.push("<table><thead><tr>");
      for (const column of columns) {
        parts.push(`<th>${escapePdfText(column)}</th>`);
      }
      parts.push("</tr></thead><tbody>");

      for (const row of rows) {
        parts.push("<tr>");
        for (const cell of row) {
          parts.push(`<td>${escapePdfText(cell)}</td>`);
        }
        parts.push("</tr>");
      }

      parts.push("</tbody></table>");
    }

    parts.push("</section>");
  }

  return parts.join("\n");
}

function ensurePdfName(name: string): string {
  const trimmed = name.trim() || "document.pdf";
  return trimmed.toLowerCase().endsWith(".pdf") ? trimmed : `${trimmed}.pdf`;
}

registerTool({
  name: "generate_pdf",
  kind: "file",
  description:
    "Buat PDF A4 yang bisa diunduh. Isi title dan sections. " +
    "Gunakan paragraf untuk narasi, bullets untuk daftar, dan table untuk perbandingan angka. " +
    "Tulis hanya informasi yang didukung oleh konteks. Labeli angka simulasi saat membuat contoh.",
  schema: GeneratePdfSchema,
  async run(args, ctx) {
    const a = GeneratePdfSchema.parse(args);

    let bodyHtml: string;

    if ("sections" in a) {
      for (const section of a.sections) {
        if (
          !section.paragraphs?.length &&
          !section.bullets?.length &&
          !section.table
        ) {
          return errorResult("INVALID_ARGS", "Bagian PDF belum memiliki isi.");
        }

        const table = section.table;
        if (
          table &&
          table.rows.some((row) => row.length !== table.columns.length)
        ) {
          return errorResult(
            "INVALID_ARGS",
            "Jumlah sel pada setiap baris tabel harus sesuai dengan jumlah kolom.",
          );
        }
      }

      bodyHtml = renderPdfDocument(a);
    } else {
      const hasMd = typeof a.markdown === "string";
      const hasHtml = typeof a.html === "string";

      if (hasMd === hasHtml) {
        return errorResult(
          "INVALID_ARGS",
          "Isi tepat satu field: markdown atau html.",
        );
      }

      bodyHtml = hasMd ? markdownToHtml(a.markdown ?? "") : (a.html ?? "");
    }

    const sanitized = sanitize(bodyHtml);
    const titleTrimmed = a.title?.trim();
    const fullHtml = wrapHtml({
      bodyHtml: sanitized,
      ...(titleTrimmed ? { title: titleTrimmed } : {}),
    });

    let pdfBuf: Buffer;
    try {
      pdfBuf = await getPdfEngine().render(fullHtml);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return errorResult(
        "PDF_ENGINE_UNAVAILABLE",
        `Render PDF gagal: ${msg}. Pastikan Chromium terpasang: bunx playwright install chromium --with-deps`,
      );
    }

    const name = ensurePdfName(a.filename);
    const summaryLine = titleTrimmed ? titleTrimmed : name;

    const saved = await saveGenerated({
      userId: ctx.userId,
      sessionId: ctx.sessionId,
      name,
      mime: "application/pdf",
      buf: pdfBuf,
      summaryLine,
      doChunk: false,
    });

    const present = a.present !== false;
    if (present) {
      ctx.emitBlock({
        type: "file",
        fileId: saved._id.toString(),
        name: saved.name,
        mime: saved.mime,
        size: saved.size,
        version: saved.version,
        preview: previewForMime(saved.mime, saved.name),
      });
    }

    return okResult({
      fileId: saved._id.toString(),
      name: saved.name,
      version: saved.version,
      size: saved.size,
      presented: present,
    });
  },
});
