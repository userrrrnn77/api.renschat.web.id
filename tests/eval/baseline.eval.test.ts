import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { computeSnapshot } from "./snapshot.js";

const baselinePath = fileURLToPath(new URL("./baseline.json", import.meta.url));

describe("eval: baseline", () => {
  test.if(existsSync(baselinePath))(
    "snapshot saat ini sama dengan baseline terekam",
    () => {
      const recorded = JSON.parse(readFileSync(baselinePath, "utf8"));
      expect(computeSnapshot()).toEqual(recorded);
    },
  );

  test("snapshot deterministik antar pemanggilan", () => {
    expect(computeSnapshot()).toEqual(computeSnapshot());
  });
});
