import JSZip from "jszip";
import { xml2js, type Element } from "xml-js";
import { posix } from "node:path";

const local = (name = "") => name.split(":").pop();
function* nodes(root: Element, name: string): Generator<Element> {
  for (const child of root.elements ?? []) {
    if (local(child.name) === name) yield child;
    if (child.elements) yield* nodes(child, name);
  }
}
async function xml(zip: JSZip, path: string, budget: { left: number }): Promise<Element> {
  const part = zip.file(path);
  if (!part) throw new Error("Bagian PPTX hilang: " + path);
  const buffers: Buffer[] = [];
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    const stream = part.nodeStream("nodebuffer");
    stream.on("data", (bytes: Buffer) => {
      size += bytes.length;
      budget.left -= bytes.length;
      if (size > 16 * 1024 * 1024 || budget.left < 0) {
        stream.pause();
        reject(new Error("XML presentasi melebihi batas baca."));
        return;
      }
      buffers.push(Buffer.from(bytes));
    }).on("error", reject).on("end", resolve).resume();
  });
  const source = Buffer.concat(buffers).toString("utf8");
  if (/<!DOCTYPE/i.test(source)) throw new Error("Deklarasi XML PPTX tidak didukung.");
  return xml2js(source, { compact: false }) as Element;
}

export async function extractPptx(buf: Buffer, maxChars: number) {
  const zip = await JSZip.loadAsync(buf);
  const budget = { left: 64 * 1024 * 1024 };
  const deck = await xml(zip, "ppt/presentation.xml", budget);
  const rels = await xml(zip, "ppt/_rels/presentation.xml.rels", budget);
  const paths = new Map<string, string>();
  for (const rel of nodes(rels, "Relationship")) {
    const a = rel.attributes ?? {};
    const target = String(a.Target ?? "");
    if (!String(a.Type).endsWith("/slide") || a.TargetMode === "External") continue;
    paths.set(String(a.Id), posix.normalize(target.startsWith("/") ? target.slice(1) : posix.join("ppt", target)));
  }
  const slides = [...nodes(deck, "sldId")];
  const parts: string[] = [];
  let used = 0, truncated = false;
  for (const [i, slide] of slides.entries()) {
    const id = Object.entries(slide.attributes ?? {}).find(([key]) => key.endsWith(":id"))?.[1];
    const path = paths.get(String(id));
    if (!path) throw new Error("Relasi slide tidak ditemukan.");
    const body = await xml(zip, path, budget);
    const lines = [...nodes(body, "p")].map(p => [...nodes(p, "t")]
      .map(t => (t.elements ?? []).map(e => e.text ?? e.cdata ?? "").join("")).join("")).filter(Boolean);
    const section = (i ? "\n\n" : "") + `## Slide ${i + 1}\n\n` + lines.join("\n");
    const left = maxChars - used;
    parts.push(section.slice(0, left));
    used += section.length;
    if (used > maxChars) { truncated = true; break; }
  }
  if (!slides.length) throw new Error("Presentasi tidak memiliki slide.");
  return { kind: "pptx", text: parts.join(""), pages: slides.length, truncated };
}
