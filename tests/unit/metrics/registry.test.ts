import { describe, expect, test } from "bun:test";
import { Registry } from "../../../src/services/metrics/registry.js";

describe("metrics registry", () => {
  test("label di luar allowlist menjadi other", () => {
    const r = new Registry();
    const c = r.counter({
      name: "t_total",
      help: "h",
      labelNames: ["kind"],
      allowed: { kind: new Set(["a", "other"]) },
    });
    c.inc({ kind: "a" });
    c.inc({ kind: "prompt rahasia user" });
    const out = r.render();
    expect(out).toContain('t_total{kind="a"} 1');
    expect(out).toContain('t_total{kind="other"} 1');
    expect(out).not.toContain("rahasia");
  });

  test("nama label terlarang ditolak", () => {
    const r = new Registry();
    for (const name of [
      "userId",
      "runId",
      "sessionId",
      "traceId",
      "fileId",
      "prompt",
      "filename",
    ]) {
      expect(() =>
        r.counter({ name: `x_${name}_total`, help: "h", labelNames: [name] }),
      ).toThrow();
    }
  });

  test("nilai label dibersihkan dari karakter berbahaya", () => {
    const r = new Registry();
    const c = r.counter({ name: "u_total", help: "h", labelNames: ["k"] });
    c.inc({ k: 'a"b\nc' });
    expect(r.render()).toContain('u_total{k="a_b_c"} 1');
  });

  test("kardinalitas dibatasi maxSeries lalu overflow ke other", () => {
    const r = new Registry();
    const c = r.counter({
      name: "cap_total",
      help: "h",
      labelNames: ["k"],
      maxSeries: 3,
    });
    for (let i = 0; i < 50; i++) c.inc({ k: `v${i}` });
    const lines = r
      .render()
      .split("\n")
      .filter((l) => l.startsWith("cap_total{"));
    expect(lines.length).toBeLessThanOrEqual(4);
    expect(lines.some((l) => l.includes('k="other"'))).toBe(true);
  });

  test("histogram: bucket kumulatif, sum, count", () => {
    const r = new Registry();
    const h = r.histogram({
      name: "d_seconds",
      help: "h",
      labelNames: ["p"],
      buckets: [0.1, 0.5, 1],
    });
    h.observe({ p: "x" }, 0.3);
    const out = r.render();
    expect(out).toContain('d_seconds_bucket{p="x",le="0.1"} 0');
    expect(out).toContain('d_seconds_bucket{p="x",le="0.5"} 1');
    expect(out).toContain('d_seconds_bucket{p="x",le="+Inf"} 1');
    expect(out).toContain('d_seconds_sum{p="x"} 0.3');
    expect(out).toContain('d_seconds_count{p="x"} 1');
  });

  test("nilai tidak valid diabaikan dan nama ganda ditolak", () => {
    const r = new Registry();
    const c = r.counter({ name: "n_total", help: "h" });
    c.inc({}, -1);
    c.inc({}, Number.NaN);
    c.inc();
    expect(r.render()).toContain("n_total 1");
    expect(() => r.counter({ name: "n_total", help: "h" })).toThrow();
  });
});
