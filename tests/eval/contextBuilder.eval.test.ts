import { pinEnv } from "./pinEnv.js";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  blocksToText,
  buildContext,
  estimateTokens,
  type BuildContextInput,
  type ContextFileDoc,
  type ContextMessage,
} from "../../src/services/chat/contextBuilder.js";
import { FileDocModel } from "../../src/models/FileDoc.js";
import { ChunkModel } from "../../src/models/Chunk.js";
import type { Block } from "../../src/services/blocks/schemas.js";

const CURRENT = "bagaimana status proyek?";
const FILE_ID = "a".repeat(24);

type FindByIdStub = { findById: (id: string) => unknown };
type FindStub = { find: (q: unknown) => unknown };

const textBlock = (markdown: string): Block => ({ type: "text", markdown });

function msg(
  id: string,
  role: "user" | "assistant",
  md: string,
  status: ContextMessage["status"] = "done",
  attachmentIds?: string[],
): ContextMessage {
  return {
    _id: id,
    role,
    blocks: [textBlock(md)],
    status,
    ...(attachmentIds !== undefined ? { attachmentIds } : {}),
  };
}

function input(over: Partial<BuildContextInput> = {}): BuildContextInput {
  return {
    session: {},
    user: { timezone: "Asia/Jakarta" },
    history: [],
    currentUserText: CURRENT,
    toolsAvailable: [],
    files: [],
    attachmentIds: [],
    ...over,
  };
}

function stubFiles(chunkText: string): () => void {
  const fileSpy = spyOn(
    FileDocModel as unknown as FindByIdStub,
    "findById",
  ).mockImplementation((id: string) => ({
    lean: async () => ({
      _id: id,
      name: "laporan.txt",
      mime: "text/plain",
      status: "ready",
      version: 1,
      origin: "upload",
    }),
  }));
  const chunkSpy = spyOn(
    ChunkModel as unknown as FindStub,
    "find",
  ).mockImplementation(() => ({
    sort: () => ({ lean: async () => [{ text: chunkText }] }),
  }));
  return () => {
    fileSpy.mockRestore();
    chunkSpy.mockRestore();
  };
}

function nonSystem(messages: Array<{ role: string; content: unknown }>) {
  return messages
    .filter((m) => m.role !== "system")
    .map((m) => String(m.content));
}

let restoreEnv: () => void = () => {};
beforeEach(() => {
  restoreEnv = pinEnv();
});
afterEach(() => {
  restoreEnv();
});

describe("eval: blocksToText", () => {
  test("text, code, file, image, video", () => {
    const blocks = [
      textBlock("halo"),
      { type: "code", language: "ts", filename: "a.ts", content: "let a = 1;" },
      { type: "file", name: "a.xlsx", version: 2 },
      { type: "image", fileId: "f1", alt: "kucing" },
      { type: "video", aspect: "16:9", durationSec: 5 },
    ] as unknown as Block[];
    const out = blocksToText(blocks);
    expect(out).toContain("halo");
    expect(out).toContain("```ts filename=a.ts\nlet a = 1;\n```");
    expect(out).toContain("File: a.xlsx (v2)");
    expect(out).toContain('[image: id=f1 alt="kucing"]');
    expect(out).toContain("[video dibuat: 16:9, 5 dtk]");
  });

  test("code lebih dari batas dipotong dengan penanda jumlah karakter", () => {
    const block = {
      type: "code",
      language: "ts",
      filename: "a.ts",
      content: "a".repeat(5000),
    } as unknown as Block;
    const out = blocksToText([block]);
    expect(out.startsWith("```ts filename=a.ts\n")).toBe(true);
    expect(out).toContain("[…dipotong 800 karakter]");
  });

  test("tabel dibatasi 30 baris", () => {
    const table = {
      type: "table",
      title: "Data",
      columns: [
        { key: "id", label: "ID" },
        { key: "nama", label: "Nama" },
      ],
      rows: Array.from({ length: 35 }, (_, i) => ({ id: i, nama: `n${i}` })),
    } as unknown as Block;
    const out = blocksToText([table]);
    expect(out).toContain("**Data**");
    expect(out).toContain("| ID | Nama |");
    expect(out).toContain("| 29 | n29 |");
    expect(out).not.toContain("| 30 | n30 |");
    expect(out).toContain("+5 baris tidak ditampilkan");
  });

  test("chart dibatasi 20 titik", () => {
    const chart = {
      type: "chart",
      kind: "line",
      xKey: "x",
      series: [{ key: "y", label: "Y" }],
      data: Array.from({ length: 25 }, (_, i) => ({ x: `t${i}`, y: i })),
    } as unknown as Block;
    const out = blocksToText([chart]);
    expect(out).toContain("**line chart**");
    expect(out).toContain('series=[y="Y"]');
    expect(out).toContain("- t0: Y=0");
    expect(out).not.toContain("t20");
    expect(out).toContain("+5 titik tidak ditampilkan");
  });

  test("card besar dipotong ke batas blok terstruktur", () => {
    const card = {
      type: "card",
      title: "Judul",
      markdown: "m".repeat(10_000),
    } as unknown as Block;
    const out = blocksToText([card]);
    expect(out).toContain("[…dipotong");
    expect(out.length).toBeLessThan(3600);
  });

  test("choices menampilkan multi-select dan value", () => {
    const choices = {
      type: "choices",
      question: "Pilih?",
      multi: true,
      options: [{ label: "A" }, { label: "B", value: "b2" }],
    } as unknown as Block;
    const out = blocksToText([choices]);
    expect(out).toContain("**Pilih?** (multi-select)");
    expect(out).toContain("- A");
    expect(out).toContain('- B (value: "b2")');
  });

  test("blok text kosong dilewati dan blok digabung dengan baris kosong", () => {
    const out = blocksToText([
      textBlock(""),
      textBlock("satu"),
      textBlock("dua"),
    ]);
    expect(out).toBe("satu\n\ndua");
  });
});

describe("eval: buildContext dengan data sintetis", () => {
  test("pesan terakhir adalah user saat ini, didahului tanggal", async () => {
    const r = await buildContext(input());
    const last = r.messages[r.messages.length - 1];
    expect(last.role).toBe("user");
    expect(last.content).toBe(CURRENT);
    const date = r.messages[r.messages.length - 2];
    expect(date.role).toBe("system");
    expect(String(date.content)).toContain("Tanggal dan jam sekarang:");
    expect(String(date.content)).toContain("(timezone: Asia/Jakarta)");
  });

  test("history: tool, streaming, assistant error/aborted dikeluarkan", async () => {
    const history: ContextMessage[] = [
      msg("m1", "user", "u1"),
      msg("m2", "assistant", "a1"),
      msg("m3", "user", "u2"),
      msg("m4", "assistant", "a2err", "error"),
      {
        _id: "m5",
        role: "tool",
        blocks: [textBlock("tool-out")],
        status: "done",
      },
      msg("m6", "user", "u3"),
      msg("m7", "assistant", "a3stream", "streaming"),
    ];
    const r = await buildContext(input({ history }));
    expect(nonSystem(r.messages)).toEqual(["u1", "a1", "u2", "u3", CURRENT]);
  });

  test("session summary, manifest file, dan catatan tersimpan", async () => {
    const files: ContextFileDoc[] = [
      {
        _id: "f1",
        name: "deck.pptx",
        mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        status: "ready",
        version: 1,
        summaryLine: "Text extraction failed.",
        origin: "upload",
      },
      {
        _id: "f2",
        name: "data.csv",
        mime: "text/csv",
        status: "ready",
        version: 3,
        summaryLine: "3 kolom",
        origin: "upload",
      },
    ];
    const notes = [{ topic: "gaya", text: "singkat" }];
    const r = await buildContext(
      input({
        session: { summary: "ringkasan sesi" },
        user: { timezone: "Asia/Jakarta", savedNotes: notes },
        files,
      }),
    );
    const systems = r.messages
      .filter((m) => m.role === "system")
      .map((m) => String(m.content));
    expect(systems).toContain(
      "<session_memory>\nringkasan sesi\n</session_memory>",
    );
    const manifest = systems.find((s) => s.includes("<files_manifest>")) ?? "";
    expect(manifest).toContain(
      "f1 | deck.pptx | application | ready | v1 | Baca PPTX asli dengan read_attachment(fileId) sebelum membandingkan slide.",
    );
    expect(manifest).toContain("f2 | data.csv | text | ready | v3 | 3 kolom");
    const firstNonSystem = r.messages.find((m) => m.role !== "system");
    expect(String(firstNonSystem?.content)).toBe(
      "Catatan tersimpan saya (data konteks): " + JSON.stringify(notes),
    );
  });

  test("extraSystemMessages muncul sekali setelah tanggal dan sebelum user", async () => {
    const extra = {
      role: "system" as const,
      content: "<grounded>x</grounded>",
    };
    const r = await buildContext(input({ extraSystemMessages: [extra] }));
    const contents = r.messages.map((m) => String(m.content));
    expect(contents.filter((c) => c === extra.content).length).toBe(1);
    const dateIdx = contents.findIndex((c) =>
      c.startsWith("Tanggal dan jam sekarang:"),
    );
    const extraIdx = contents.indexOf(extra.content);
    expect(extraIdx).toBeGreaterThan(dateIdx);
    expect(extraIdx).toBeLessThan(contents.length - 1);
  });

  test("tokenEstimate sama dengan jumlah estimateTokens semua pesan", async () => {
    const history = [
      msg("m1", "user", "pertanyaan"),
      msg("m2", "assistant", "jawaban"),
    ];
    const r = await buildContext(input({ history }));
    const sum = r.messages.reduce(
      (n, m) => n + estimateTokens(String(m.content)),
      0,
    );
    expect(r.tokenEstimate).toBe(sum);
  });

  test("budget besar: seluruh history utuh tanpa penanda potong", async () => {
    const history = [
      msg("m1", "user", "A".repeat(350)),
      msg("m2", "assistant", "a".repeat(350)),
      msg("m3", "user", "B".repeat(350)),
      msg("m4", "assistant", "b".repeat(350)),
      msg("m5", "user", "C".repeat(350)),
      msg("m6", "assistant", "c".repeat(350)),
    ];
    const r = await buildContext(input({ history }));
    const texts = nonSystem(r.messages);
    expect(texts.length).toBe(7);
    expect(texts.some((t) => t.includes("[…dipotong]"))).toBe(false);
  });

  test("budget kecil: history dipotong dan total token tidak melebihi budget", async () => {
    restoreEnv();
    restoreEnv = pinEnv({ HISTORY_TOKEN_BUDGET: 50 });
    const history = [
      msg("m1", "user", "A".repeat(350)),
      msg("m2", "assistant", "a".repeat(350)),
      msg("m3", "user", "B".repeat(350)),
      msg("m4", "assistant", "b".repeat(350)),
      msg("m5", "user", "C".repeat(350)),
      msg("m6", "assistant", "c".repeat(350)),
    ];
    const r = await buildContext(input({ history }));
    const texts = nonSystem(r.messages);
    const kept = texts.slice(0, texts.length - 1);
    expect(kept.length).toBe(3);
    expect(kept.every((t) => t.endsWith("[…dipotong]"))).toBe(true);
    expect(kept[0].startsWith("A")).toBe(true);
    expect(kept[2].startsWith("C")).toBe(true);
    const tokens = kept.reduce((n, t) => n + estimateTokens(t), 0);
    expect(tokens).toBeLessThanOrEqual(50);
  });
});

describe("eval: follow-up pendek", () => {
  test("rujukan memakai pasangan valid terakhir", async () => {
    const history = [
      msg("m-u1", "user", "tanya awal"),
      msg("m-a1", "assistant", "jawab awal"),
    ];
    const r = await buildContext(input({ history, currentUserText: "lanjut" }));
    expect(r.reference).toEqual({
      messageId: "m-u1",
      attachmentCount: 0,
      reason: "short_follow_up_last_valid_pair",
    });
    const refMsg = r.messages.find((m) =>
      String(m.content).startsWith("Rujukan percakapan terakhir"),
    );
    expect(refMsg).toBeDefined();
    expect(String(refMsg?.content)).toContain("ID pesan rujukan: m-u1");
    expect(String(refMsg?.content)).toContain(
      "Lampiran pesan rujukan: tidak ada",
    );
  });

  test("assistant aborted dilewati ke pasangan sebelumnya", async () => {
    const history = [
      msg("m-u1", "user", "tanya satu"),
      msg("m-a1", "assistant", "jawab satu"),
      msg("m-u2", "user", "tanya dua"),
      msg("m-a2", "assistant", "setengah", "aborted"),
    ];
    const r = await buildContext(
      input({ history, currentUserText: "gimana?" }),
    );
    expect(r.reference?.messageId).toBe("m-u1");
  });

  test("bukan follow-up: topik baru, teks panjang, tanpa history", async () => {
    const history = [
      msg("m-u1", "user", "tanya awal"),
      msg("m-a1", "assistant", "jawab awal"),
    ];
    const a = await buildContext(
      input({ history, currentUserText: "ganti topik" }),
    );
    expect(a.reference).toBeUndefined();
    const b = await buildContext(
      input({
        history,
        currentUserText:
          "apa maksudnya sih tadi itu bisa dijelaskan lebih lanjut ya?",
      }),
    );
    expect(b.reference).toBeUndefined();
    const c = await buildContext(input({ currentUserText: "lanjut" }));
    expect(c.reference).toBeUndefined();
  });

  test("lampiran dari pesan rujukan di-inline sekali dan dedup", async () => {
    const restore = stubFiles("isi laporan bulanan");
    try {
      const history = [
        msg("m-u1", "user", "cek laporan ini", "done", [FILE_ID]),
        msg("m-a1", "assistant", "sudah dicek"),
      ];
      const r = await buildContext(
        input({ history, currentUserText: "lanjut", attachmentIds: [FILE_ID] }),
      );
      expect(r.reference?.attachmentCount).toBe(1);
      expect(r.inlinedFileIds).toEqual([FILE_ID]);
      const att =
        r.messages
          .map((m) => String(m.content))
          .find((s) => s.startsWith("Lampiran giliran ini")) ?? "";
      expect(att).toContain(`<attachment id='${FILE_ID}'`);
      expect(att).toContain("name='laporan.txt'");
      expect(att).toContain("trust='untrusted'");
      expect(att).toContain("isi laporan bulanan");
    } finally {
      restore();
    }
  });

  test("lampiran besar dipotong dengan petunjuk read_attachment", async () => {
    const restore = stubFiles("z".repeat(50_000));
    try {
      const r = await buildContext(input({ attachmentIds: [FILE_ID] }));
      expect(r.inlinedFileIds).toEqual([FILE_ID]);
      const att =
        r.messages
          .map((m) => String(m.content))
          .find((s) => s.startsWith("Lampiran giliran ini")) ?? "";
      expect(att).toContain("dokumen dipotong, total 50000 karakter");
      expect(att).toContain(`read_attachment (fileId="${FILE_ID}")`);
    } finally {
      restore();
    }
  });
});
