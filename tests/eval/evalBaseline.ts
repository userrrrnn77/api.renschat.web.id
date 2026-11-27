import { writeFileSync } from "node:fs";
import { computeSnapshot } from "../tests/eval/snapshot.js";

const target = new URL("../tests/eval/baseline.json", import.meta.url);
const snapshot = computeSnapshot();
writeFileSync(target, `${JSON.stringify(snapshot, null, 2)}\n`);

console.log(
  `baseline ditulis: ${Object.keys(snapshot.routing).length} routing, ${Object.keys(snapshot.promptComplexity).length} kompleksitas, ${Object.keys(snapshot.recall).length} recall`,
);
