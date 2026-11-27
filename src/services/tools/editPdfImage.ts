import { z } from "zod";
import { registerTool, okResult, errorResult } from "./registry.js";
import { saveGenerated } from "./saveGenerated.js";
import { readSessionFile } from "./attachmentBytes.js";
import { overlayImage } from "./pdfOverlay.js";

const schema = z.object({
  pdfFileId: z.string().regex(/^[a-f\d]{24}$/i),
  imageFileId: z.string().regex(/^[a-f\d]{24}$/i),
  page: z
    .number()
    .int()
    .positive()
    .describe("Physical page number, starting at 1."),
  position: z
    .enum(["center", "top-left", "top-right", "bottom-left", "bottom-right"])
    .optional(),
  widthPercent: z.number().min(1).max(100).optional(),
});
registerTool({
  name: "place_image_in_pdf",
  kind: "file",
  schema,
  description:
    "Tempel gambar milik user ke halaman PDF asli dan tampilkan salinan PDF untuk diunduh. Pilih ID dari manifest. Jika dokumen, gambar atau nomor halaman ambigu, tanyakan dulu. Default posisi tengah dan lebar 30%.",
  async run(args, ctx) {
    const a = schema.parse(args);
    const [pdf, image] = await Promise.all([
      readSessionFile(a.pdfFileId, ctx),
      readSessionFile(a.imageFileId, ctx),
    ]);
    if (pdf.file.mime !== "application/pdf" && !/\.pdf$/i.test(pdf.file.name))
      return errorResult("INVALID_PDF", "Pilih dokumen PDF sumber.");
    if (!image.file.mime.startsWith("image/"))
      return errorResult("INVALID_IMAGE", "Pilih lampiran gambar sumber.");
    let buf: Buffer;
    try {
      buf = await overlayImage(
        pdf.bytes,
        image.bytes,
        a.page,
        a.position ?? "center",
        a.widthPercent ?? 30,
      );
    } catch (err) {
      return errorResult(
        "PDF_EDIT_FAILED",
        err instanceof Error ? err.message : "PDF atau gambar gagal dibaca.",
      );
    }
    ctx.abortSignal.throwIfAborted();
    const saved = await saveGenerated({
      userId: ctx.userId,
      sessionId: ctx.sessionId,
      name: pdf.file.name.replace(/\.pdf$/i, "").slice(0, 170) + "-edited.pdf",
      mime: "application/pdf",
      buf,
      doChunk: false,
      summaryLine: `Gambar dari ${image.file.name} ditempel di halaman ${a.page}.`,
    });
    const fileId = String(saved._id);
    ctx.emitBlock({
      type: "file",
      fileId,
      name: saved.name,
      mime: saved.mime,
      size: saved.size,
      version: saved.version,
      preview: "pdf",
    });
    return okResult({
      fileId,
      name: saved.name,
      page: a.page,
      presented: true,
    });
  },
});
