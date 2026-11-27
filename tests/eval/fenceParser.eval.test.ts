import { describe, expect, test } from "bun:test";
import { FenceParser } from "../../src/services/llm/fenceParser.js";
import type { Block } from "../../src/services/blocks/schemas.js";

interface Ev {
  kind: "start" | "delta" | "end";
  index: number;
  payload: unknown;
}

function parse(chunks: string[]): { blocks: Block[]; events: Ev[] } {
  const events: Ev[] = [];
  const parser = new FenceParser({
    start: (index, block) => {
      events.push({ kind: "start", index, payload: block });
    },
    delta: (index, delta) => {
      events.push({ kind: "delta", index, payload: delta });
    },
    end: (index, block) => {
      events.push({ kind: "end", index, payload: block });
    },
  });
  for (const chunk of chunks) parser.feed(chunk);
  const blocks = parser.finish();
  return { blocks, events };
}

function splitEvery(doc: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < doc.length; i += size) out.push(doc.slice(i, i + size));
  return out;
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function splitRandom(doc: string, seed: number): string[] {
  const rnd = mulberry32(seed);
  const out: string[] = [];
  let i = 0;
  while (i < doc.length) {
    const size = 1 + Math.floor(rnd() * 9);
    out.push(doc.slice(i, i + size));
    i += size;
  }
  return out;
}

function bodyOf(block: Block): string {
  if (block.type === "text") return block.markdown;
  if (block.type === "code") return block.content;
  return "";
}

interface Fixture {
  name: string;
  doc: string;
  expected: Block[];
}

const FIXTURES: Fixture[] = [
  {
    name: "teks, kode dengan filename, teks",
    doc: "Halo dunia\n```ts filename=a.ts\nconst a = 1;\nconst b = 2;\n```\nSelesai\n",
    expected: [
      { type: "text", markdown: "Halo dunia\n" },
      {
        type: "code",
        language: "ts",
        filename: "a.ts",
        content: "const a = 1;\nconst b = 2;",
      },
      { type: "text", markdown: "Selesai\n" },
    ] as Block[],
  },
  {
    name: "dua blok kode berurutan",
    doc: "```js\na\n```\n```py\nb\n```\n",
    expected: [
      { type: "code", language: "js", content: "a" },
      { type: "code", language: "py", content: "b" },
    ] as Block[],
  },
  {
    name: "backtick inline tidak membuka fence",
    doc: "Gunakan `npm i` lalu ``dua`` selesai",
    expected: [
      { type: "text", markdown: "Gunakan `npm i` lalu ``dua`` selesai" },
    ] as Block[],
  },
  {
    name: "fence tidak ditutup saat stream berakhir",
    doc: "Kode:\n```py\nprint(1)",
    expected: [
      { type: "text", markdown: "Kode:\n" },
      { type: "code", language: "py", content: "print(1)" },
    ] as Block[],
  },
  {
    name: "fence penutup di akhir tanpa newline",
    doc: "```py\nprint(1)\n```",
    expected: [
      { type: "code", language: "py", content: "print(1)" },
    ] as Block[],
  },
  {
    name: "info string huruf besar, filename ber-quote, backtick di isi kode",
    doc: '```TS filename="a.ts"\nlet x = `t`;\n`tpl` line\n```\n',
    expected: [
      {
        type: "code",
        language: "ts",
        filename: "a.ts",
        content: "let x = `t`;\n`tpl` line",
      },
    ] as Block[],
  },
  {
    name: "fence tanpa bahasa jadi text",
    doc: "Contoh:\n```\nplain\n```\nok",
    expected: [
      { type: "text", markdown: "Contoh:\n" },
      { type: "code", language: "text", content: "plain" },
      { type: "text", markdown: "ok" },
    ] as Block[],
  },
  {
    name: "teks Indonesia multi paragraf tanpa fence",
    doc: "Paragraf satu.\n\nParagraf dua dengan `inline`.\n",
    expected: [
      {
        type: "text",
        markdown: "Paragraf satu.\n\nParagraf dua dengan `inline`.\n",
      },
    ] as Block[],
  },
];

describe("eval: FenceParser", () => {
  for (const fx of FIXTURES) {
    describe(fx.name, () => {
      test("satu chunk sama dengan ekspektasi", () => {
        expect(parse([fx.doc]).blocks).toEqual(fx.expected);
      });

      test("semua ukuran chunk tetap sama", () => {
        for (let size = 1; size <= fx.doc.length; size++) {
          const { blocks } = parse(splitEvery(fx.doc, size));
          expect({ size, blocks }).toEqual({ size, blocks: fx.expected });
        }
      });

      test("split acak berbenih tetap sama", () => {
        for (let seed = 1; seed <= 40; seed++) {
          const { blocks } = parse(splitRandom(fx.doc, seed));
          expect({ seed, blocks }).toEqual({ seed, blocks: fx.expected });
        }
      });

      test("event konsisten: start sebelum end, delta menyusun isi akhir", () => {
        for (const chunks of [
          [fx.doc],
          splitEvery(fx.doc, 1),
          splitRandom(fx.doc, 7),
        ]) {
          const { blocks, events } = parse(chunks);
          blocks.forEach((block, i) => {
            const mine = events.filter((e) => e.index === i);
            expect(mine[0]?.kind).toBe("start");
            expect(mine[mine.length - 1]?.kind).toBe("end");
            expect(mine.filter((e) => e.kind === "start").length).toBe(1);
            expect(mine.filter((e) => e.kind === "end").length).toBe(1);
            const joined = mine
              .filter((e) => e.kind === "delta")
              .map((e) => String(e.payload))
              .join("");
            expect(joined).toBe(bodyOf(block));
            expect(mine[mine.length - 1]?.payload).toEqual(block);
          });
          const indices = [...new Set(events.map((e) => e.index))];
          expect(indices).toEqual(blocks.map((_, i) => i));
        }
      });
    });
  }

  test("feed string kosong tidak menghasilkan blok", () => {
    expect(parse(["", ""]).blocks).toEqual([]);
  });

  test.todo(
    "blok kosong dengan fence penutup terbelah tepat setelah newline pembuka",
  );
});
