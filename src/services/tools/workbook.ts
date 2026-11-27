import { z } from "zod";
import * as XLSX from "xlsx";
import { readSessionFile } from "./attachmentBytes.js";
import { registerTool, errorResult, okResult } from "./registry.js";

const schema = z.object({
  fileId: z.string().regex(/^[a-f\d]{24}$/i),
  action: z.enum(["sheets", "read", "sum"]),
  sheet: z.string().optional(),
  range: z.string().regex(/^[A-Z]{1,3}[1-9]\d{0,6}(:[A-Z]{1,3}[1-9]\d{0,6})?$/i).optional(),
});
registerTool({
  name: "inspect_workbook", kind: "attachment", schema,
  description: "Read original XLSX/XLS. List sheet names and ranges, read up to 100 cells, or sum a numeric range (up to 200000 cells). Use precise addresses. Formula values use cached results.",
  async run(args, ctx) {
    const a = schema.parse(args);
    const { file, bytes } = await readSessionFile(a.fileId, ctx);
    if (!/\.xlsx?$/i.test(file.name)) return errorResult("INVALID_FILE", "Pilih file XLS atau XLSX.");
    const wb = XLSX.read(bytes, { type: "array" });
    if (a.action === "sheets") return okResult({ sheets: wb.SheetNames.map(name => ({
      name, range: wb.Sheets[name]?.["!ref"] ?? null,
    })) }, 16000);
    const sheet = a.sheet ? wb.Sheets[a.sheet] : undefined;
    if (!sheet || !a.range) return errorResult("INVALID_RANGE", "Sebutkan sheet dan range.");
    const range = XLSX.utils.decode_range(a.range.toUpperCase());
    const rows = range.e.r - range.s.r + 1, cols = range.e.c - range.s.c + 1;
    if (rows < 1 || cols < 1 || rows * cols > (a.action === "sum" ? 200000 : 100))
      return errorResult("INVALID_RANGE", "Pilih range lebih kecil dengan urutan alamat menaik.");
    const cells: Record<string, unknown> = {};
    let total = 0, numericCells = 0;
    for (let r = range.s.r; r <= range.e.r; r++) {
      for (let c = range.s.c; c <= range.e.c; c++) {
        const address = XLSX.utils.encode_cell({ r, c });
        const cell: XLSX.CellObject | undefined = sheet[address];
        if (!cell) continue;
        if (a.action === "read") cells[address] = cell.w ?? cell.v ?? cell.f;
        else if (cell.t === "e" || (cell.f && cell.v == null))
          return errorResult("UNRESOLVED_CELL", `Periksa ${address}: nilai tidak tersedia.`);
        else if (typeof cell.v === "number") { total += cell.v; numericCells++; }
      }
    }
    const evidence = { file: file.name, sheet: a.sheet, range: a.range };
    return okResult(a.action === "read" ? { ...evidence, cells } : { ...evidence, total, numericCells }, 16000);
  },
});
