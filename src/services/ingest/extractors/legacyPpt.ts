import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { extractPptx } from "./pptx.js";
import { env } from "../../../config/env.js";

const convert = promisify(execFile);
export async function extractLegacyPpt(bytes: Buffer) {
  const dir = await mkdtemp(join(tmpdir(), "rens-slides-"));
  try {
    const src = join(dir, "slides.ppt");
    await writeFile(src, bytes);
    await convert("soffice", [
      "-env:UserInstallation=" + pathToFileURL(join(dir, "profile")).href,
      "--headless", "--convert-to", "pptx", "--outdir", dir, src,
    ], { timeout: 45000, killSignal: "SIGKILL", maxBuffer: 256 * 1024 });
    return await extractPptx(await readFile(join(dir, "slides.pptx")), env.MAX_DOC_CHARS);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
