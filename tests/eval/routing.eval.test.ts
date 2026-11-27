import { pinEnv } from "./pinEnv.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { classifyTurn } from "../../src/services/harness/harness.js";
import {
  applySabotage,
  buildRoutingCases,
  expectedMaxTokens,
  toHarnessInput,
} from "./fixtures/routingCases.js";

const cases = applySabotage(buildRoutingCases());

describe("eval: routing per kasus", () => {
  let restore: () => void = () => {};
  const rows: string[] = [];

  beforeAll(() => {
    restore = pinEnv();
  });

  afterAll(() => {
    restore();
    console.log(`[routing] ${cases.length} kasus\n${rows.join("\n")}`);
  });

  for (const rc of cases) {
    test(`[${rc.category}] ${rc.id}`, () => {
      const d = classifyTurn(toHarnessInput(rc));
      rows.push(
        `${rc.id} -> ${d.complexity} ${d.model} reasoning=${d.reasoning} maxTokens=${d.maxTokens}`,
      );
      expect(d.complexity).toBe(rc.expect.complexity);
      expect(d.model).toBe(
        rc.expect.model === "main" ? "eval/main" : "eval/fast",
      );
      expect(d.reasoning).toBe(rc.expect.reasoning);
      expect(d.maxTokens).toBe(expectedMaxTokens(rc));
    });
  }

  test("jumlah kasus berlabel sekitar 50", () => {
    expect(cases.length).toBeGreaterThanOrEqual(50);
  });

  test("deterministik: dua kali jalan identik", () => {
    const a = cases.map((rc) => classifyTurn(toHarnessInput(rc)));
    const b = cases.map((rc) => classifyTurn(toHarnessInput(rc)));
    expect(a).toEqual(b);
  });
});

describe("eval: routing dengan konfigurasi lain", () => {
  test("HARNESS_ENABLED=false memaksa standard di MODEL_MAIN", () => {
    const restore = pinEnv({ HARNESS_ENABLED: false });
    try {
      const d = classifyTurn({
        text: "halo",
        attachmentCount: 0,
        fileCount: 0,
        historyLen: 0,
        hasRetrieval: false,
      });
      expect(d.complexity).toBe("standard");
      expect(d.model).toBe("eval/main");
      expect(d.reasoning).toBe("medium");
      expect(d.maxTokens).toBe(4096);
    } finally {
      restore();
    }
  });

  test("HARNESS_ROUTE_FAST=false: simple tetap di MODEL_MAIN dengan reasoning off", () => {
    const restore = pinEnv({ HARNESS_ROUTE_FAST: false });
    try {
      const d = classifyTurn({
        text: "halo bre",
        attachmentCount: 0,
        fileCount: 0,
        historyLen: 0,
        hasRetrieval: false,
      });
      expect(d.complexity).toBe("simple");
      expect(d.model).toBe("eval/main");
      expect(d.reasoning).toBe("off");
    } finally {
      restore();
    }
  });
});
