import { describe, expect, test } from "bun:test";
import {
  errorResult,
  okResult,
  truncateResult,
} from "../../src/services/tools/registry.js";

const ENVELOPE_OVERHEAD = JSON.stringify({
  ok: false,
  error: "RESULT_TRUNCATED",
  preview: "",
}).length;

describe("eval: truncateResult", () => {
  test("di bawah batas dikembalikan apa adanya", () => {
    const s = JSON.stringify({ ok: true, a: 1 });
    expect(truncateResult(s, 2048)).toBe(s);
  });

  test("melebihi batas menghasilkan JSON valid dalam batas panjang", () => {
    const s = "a".repeat(500);
    const out = truncateResult(s, 100);
    expect(out.length).toBeLessThanOrEqual(100);
    const parsed = JSON.parse(out) as {
      ok: boolean;
      error: string;
      preview: string;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe("RESULT_TRUNCATED");
    expect(parsed.preview.length).toBeGreaterThan(0);
    expect(s.startsWith(parsed.preview)).toBe(true);
  });

  test("preview maksimal untuk setiap batas ASCII", () => {
    const s = "abcdefghij".repeat(30);
    for (let max = ENVELOPE_OVERHEAD; max <= ENVELOPE_OVERHEAD + 80; max++) {
      const out = truncateResult(s, max);
      expect(out.length).toBeLessThanOrEqual(max);
      const parsed = JSON.parse(out) as { preview: string };
      expect(parsed.preview.length).toBe(max - ENVELOPE_OVERHEAD);
    }
  });

  test("karakter yang di-escape dihitung dari hasil serialisasi", () => {
    const s = '"'.repeat(500);
    const out = truncateResult(s, 120);
    expect(out.length).toBeLessThanOrEqual(120);
    const parsed = JSON.parse(out) as { preview: string };
    expect(s.startsWith(parsed.preview)).toBe(true);
  });

  test("surrogate pair tidak merusak JSON", () => {
    const s = "😀".repeat(200);
    for (let max = ENVELOPE_OVERHEAD; max <= ENVELOPE_OVERHEAD + 40; max++) {
      const out = truncateResult(s, max);
      expect(out.length).toBeLessThanOrEqual(max);
      expect(() => JSON.parse(out)).not.toThrow();
    }
  });

  test("batas sangat kecil", () => {
    const s = "a".repeat(500);
    expect(truncateResult(s, 0)).toBe("");
    expect(truncateResult(s, 3)).toBe("0");
    expect(truncateResult(s, 20)).toBe("null");
    expect(truncateResult(s, ENVELOPE_OVERHEAD - 1)).toBe("null");
  });

  test("okResult dan errorResult selalu menghasilkan JSON valid ≤ 2048", () => {
    const big = okResult({ data: "x".repeat(5000) });
    expect(big.ok).toBe(true);
    expect(big.content.length).toBeLessThanOrEqual(2048);
    expect(() => JSON.parse(big.content)).not.toThrow();

    const small = okResult({ n: 1 });
    expect(JSON.parse(small.content)).toEqual({ ok: true, n: 1 });

    const err = errorResult("BAD_INPUT", "salah", { field: "x" });
    expect(err.ok).toBe(false);
    expect(err.errorCode).toBe("BAD_INPUT");
    expect(JSON.parse(err.content)).toEqual({
      ok: false,
      error: "BAD_INPUT",
      message: "salah",
      hint: { field: "x" },
    });

    const bigErr = errorResult("BAD_INPUT", "m".repeat(5000));
    expect(bigErr.content.length).toBeLessThanOrEqual(2048);
    expect(() => JSON.parse(bigErr.content)).not.toThrow();
  });

  test("maxLen kustom dihormati", () => {
    const out = okResult({ data: "y".repeat(1000) }, 200).content;
    expect(out.length).toBeLessThanOrEqual(200);
    expect(() => JSON.parse(out)).not.toThrow();
  });
});
