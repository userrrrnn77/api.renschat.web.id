import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (rel: string): string =>
  readFileSync(new URL(`../../../ops/observability/${rel}`, import.meta.url), "utf8");

const FORBIDDEN = /userId|runId|sessionId|traceId|fileId|prompt|filename/i;

describe("konfigurasi observability", () => {
  test("dashboard valid dan query bebas label sensitif", () => {
    const dashboard = JSON.parse(read("grafana/dashboards/renschat-turns.json")) as {
      panels: Array<{ targets: Array<{ expr: string; legendFormat?: string }> }>;
    };
    expect(dashboard.panels.length).toBeGreaterThanOrEqual(10);
    for (const panel of dashboard.panels) {
      for (const target of panel.targets) {
        // Only exempt the known metric name in vector-selector position.
        // Its label filters, grouping keys and legend remain checked.
        const expr = target.expr.replace(/\brenschat_prompt_cache_events_total\b(?=\s*[\[{])/g, "metric");
        expect(expr).not.toMatch(FORBIDDEN);
        expect(target.legendFormat ?? "").not.toMatch(FORBIDDEN);
      }
    }
  });

  test("panel token terlapor tersembunyi saat tidak ada call yang melapor", () => {
    const text = read("grafana/dashboards/renschat-turns.json");
    expect(text).toContain('usage=\\"reported\\"}[5m])) > 0)');
    expect(text).toContain("source=\\\"estimated\\\"");
  });

  test("setiap alert berbasis rasio memiliki minimum volume sampel", () => {
    const text = read("alerts.yml");
    const alerts = text.match(/- alert:/g)?.length ?? 0;
    const guarded = text.match(/>= 20/g)?.length ?? 0;
    expect(alerts).toBeGreaterThanOrEqual(5);
    expect(guarded).toBeGreaterThanOrEqual(alerts - 1);
  });

  test("prometheus memakai bearer token dari file", () => {
    const text = read("prometheus.yml");
    expect(text).toContain("/internal/metrics");
    expect(text).toContain("credentials_file");
  });
});