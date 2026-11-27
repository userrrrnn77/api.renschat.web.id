// src/services/ingest/extractors/office.ts

import { env } from "../../../config/env.js";
import mammoth from 'mammoth';
import TurndownService from 'turndown';
import ExcelJS from 'exceljs';
import * as XLSX from 'xlsx';
import Papa from 'papaparse';

export interface OfficeExtract {
  kind: string;
  text: string;
  pages?: number;
  sheets?: number;
  truncated?: boolean;
}

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
});

// ─── DOCX ──────────────────────────────────────────────────────────────────

export async function extractDocx(buf: Buffer): Promise<OfficeExtract> {
  const result = await mammoth.convertToHtml({ buffer: buf });
  const md = turndown.turndown(result.value);
  return { kind: 'docx', text: md };
}

// ─── XLSX ──────────────────────────────────────────────────────────────────

export async function extractXlsx(buf: Buffer): Promise<OfficeExtract> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);
  const parts: string[] = [];
  let chars = 0;
  let truncated = false;
  wb.eachSheet(sheet => {
    if (truncated) return;
    const heading = `### Sheet: ${sheet.name}`;
    parts.push(heading);
    chars += heading.length + 1;
    sheet.eachRow(row => {
      if (truncated) return;
      const cells: string[] = [];
      row.eachCell(cell => cells.push(`${cell.address}=${cell.text}`));
      const line = cells.join(" | ");
      if (chars + line.length + 1 > env.MAX_DOC_CHARS) { truncated = true; return; }
      parts.push(line);
      chars += line.length + 1;
    });
  });
  return { kind: "xlsx", text: parts.join("\n"), sheets: wb.worksheets.length, truncated };
}

// ─── XLS (legacy) ─────────────────────────────────────────────────────────

export function extractXls(buf: Buffer): OfficeExtract {
  const wb = XLSX.read(buf, { type: 'buffer' });
  const parts: string[] = [];
  for (const name of wb.SheetNames) {
    const csv = XLSX.utils.sheet_to_csv(wb.Sheets[name]);
    parts.push(`### Sheet: ${name}\n\n${csv}`);
  }
  return { kind: 'xls', text: parts.join('\n\n'), sheets: wb.SheetNames.length };
}

// ─── CSV → teks (per PRD: baca UTF-8 apa adanya, biar model yang urus) ────

export function extractCsv(buf: Buffer): OfficeExtract {
  const raw = buf.toString('utf-8');
  // Parse sekedar untuk validasi dan hitung baris.
  const parsed = Papa.parse(raw, { header: true, skipEmptyLines: true });
  const rows = parsed.data.length;
  return { kind: 'csv', text: `# CSV (${rows} baris)\n\n${raw}` };
}

// ─── PPTX / ODT / ODP / RTF via officeparser ──────────────────────────────

export async function extractOfficeText(buf: Buffer): Promise<OfficeExtract> {
  const { OfficeParser } = await import("officeparser");
  const ast = await OfficeParser.parseOffice(buf);
  const slides = ast.content.filter(node => node.type === "slide");
  const text = slides.length
    ? slides.map((slide, i) => `## Slide ${i + 1}\n\n${slide.text ?? ""}`).join("\n\n")
    : String((await ast.to("text")).value);
  return { kind: "office", text };
}
