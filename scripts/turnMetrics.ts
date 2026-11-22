import { createInterface } from "node:readline";

const durations: number[] = [];
const failures = new Map<string, number>();
let partial = 0,
  completed = 0,
  aborted = 0,
  cached = 0,
  measuredTokens = 0,
  tokenSamples = 0;
for await (const line of createInterface({ input: process.stdin })) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    continue;
  }
  if (
    event?.metric !== "turn.outcome.v1" ||
    !Number.isFinite(event.durationMs) ||
    event.durationMs < 0
  )
    continue;
  durations.push(event.durationMs);
  if (event.status === "done" && event.partial) partial++;
  else if (event.status === "done") completed++;
  else if (event.status === "aborted") aborted++;
  else {
    const code = String(event.errorCode ?? "UNKNOWN");
    failures.set(code, (failures.get(code) ?? 0) + 1);
  }
  if (event.cached) cached++;
  if (Number.isFinite(event.lastReportedTokens)) {
    measuredTokens += event.lastReportedTokens;
    tokenSamples++;
  }
}
durations.sort((a, b) => a - b);
console.log(
  JSON.stringify(
    {
      turns: durations.length,
      completed,
      partial,
      aborted,
      cached,
      p95Ms: durations[Math.ceil(durations.length * 0.95) - 1] ?? null,
      sumLastReportedTokens: tokenSamples ? measuredTokens : null,
      tokenSamples,
      failures: Object.fromEntries(failures),
    },
    null,
    2,
  ),
);
