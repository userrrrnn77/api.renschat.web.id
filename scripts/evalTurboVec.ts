// scripts/evalTurboVec.ts
//
// Phase 1 — kontrak retrieval dan baseline lokal.
//
// Runner lokal deterministik untuk membandingkan baseline exact-cosine
// dengan hasil store aktual nanti (Phase 4). Script ini TIDAK membuka DB,
// TIDAK melakukan seed/cleanup, dan hanya memakai fixture sintetis.
//
// Usage dari root backend:
//   bun run scripts/evalTurboVec.ts --out ops/eval/phase1-turbovec-baseline.json

import { parseArgs } from "node:util";
import { mkdir, writeFile, readdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const TOP_K = 6;
const WARMUP_RUNS = 5;
const MEASURED_RUNS = 30;
const DIM = 8;

const DEFAULT_OUT = "ops/eval/phase1-turbovec-baseline.json";

interface FixtureChunk {
  id: string;
  sessionId: string;
  fileId: string;
  idx: number;
  embedding: number[];
}

interface QuerySpec {
  id: string;
  scope: {
    sessionId: string;
    fileId?: string;
  };
  vector: number[];
  relevantLabels: string[];
}

interface ScoredChunk {
  chunk: FixtureChunk;
  sim: number;
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

function stableCompare(a: ScoredChunk, b: ScoredChunk): number {
  if (b.sim !== a.sim) return b.sim - a.sim;
  const fileCmp = a.chunk.fileId.localeCompare(b.chunk.fileId);
  if (fileCmp !== 0) return fileCmp;
  if (a.chunk.idx !== b.chunk.idx) return a.chunk.idx - b.chunk.idx;
  return a.chunk.id.localeCompare(b.chunk.id);
}

function addFile(
  chunks: FixtureChunk[],
  sessionId: string,
  fileId: string,
  specs: Array<{ idx: number; embedding: number[] }>,
): void {
  for (const spec of specs) {
    if (spec.embedding.length !== DIM) {
      throw new Error(
        `fixture embedding dimension mismatch: ${sessionId}/${fileId}/c${spec.idx}`,
      );
    }
    chunks.push({
      id: `${sessionId}/${fileId}/c${spec.idx}`,
      sessionId,
      fileId,
      idx: spec.idx,
      embedding: spec.embedding,
    });
  }
}

function buildSession(sessionId: string): FixtureChunk[] {
  const chunks: FixtureChunk[] = [];

  // File f1: hanya 3 chunk, sehingga top-6 mengembalikan < 6 hasil.
  addFile(chunks, sessionId, "f1", [
    { idx: 0, embedding: [1, 0, 0, 0, 0, 0, 0, 0] },
    { idx: 1, embedding: [0.8, 0.6, 0, 0, 0, 0, 0, 0] },
    { idx: 2, embedding: [0, 1, 0, 0, 0, 0, 0, 0] },
  ]);

  // File f2: 8 chunk, cukup untuk top-6 dan recall < 1.
  addFile(chunks, sessionId, "f2", [
    { idx: 0, embedding: [0.6, 0.8, 0, 0, 0, 0, 0, 0] },
    { idx: 1, embedding: [0.5, 0.5, 0.5, 0.5, 0, 0, 0, 0] },
    { idx: 2, embedding: [0, 0, 1, 0, 0, 0, 0, 0] },
    { idx: 3, embedding: [0, 0.7, 0.7, 0, 0, 0, 0, 0] },
    { idx: 4, embedding: [0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1] },
    { idx: 5, embedding: [0, 0, 0, 1, 0, 0, 0, 0] },
    { idx: 6, embedding: [0.2, 0, 0, 0, 0.9, 0, 0, 0] },
    { idx: 7, embedding: [0, 0, 0, 0, 0, 0, 0, 1] },
  ]);

  // File f3: tetangga tambahan untuk query session-wide.
  addFile(chunks, sessionId, "f3", [
    { idx: 0, embedding: [0.3, 0.3, 0, 0, 0, 0, 0, 0] },
    { idx: 1, embedding: [0, 0, 0, 0, 0, 0, 1, 0] },
  ]);

  return chunks;
}

function buildFixture(): FixtureChunk[] {
  return [...buildSession("s1"), ...buildSession("s2")];
}

const QUERIES: QuerySpec[] = [
  {
    id: "q-s1-f1",
    scope: { sessionId: "s1", fileId: "f1" },
    vector: [1, 0, 0, 0, 0, 0, 0, 0],
    relevantLabels: ["s1/f1/c0", "s1/f1/c1"],
  },
  {
    id: "q-s2-f1",
    scope: { sessionId: "s2", fileId: "f1" },
    vector: [1, 0, 0, 0, 0, 0, 0, 0],
    relevantLabels: ["s2/f1/c0", "s2/f1/c1"],
  },
  {
    id: "q-s1-all-qb",
    scope: { sessionId: "s1" },
    vector: [0, 1, 0, 0, 0, 0, 0, 0],
    relevantLabels: ["s1/f1/c2", "s1/f2/c3", "s1/f2/c7"],
  },
  {
    id: "q-s2-all-qb",
    scope: { sessionId: "s2" },
    vector: [0, 1, 0, 0, 0, 0, 0, 0],
    relevantLabels: ["s2/f1/c2", "s2/f2/c3", "s2/f2/c7"],
  },
  {
    id: "q-s1-f2-qc",
    scope: { sessionId: "s1", fileId: "f2" },
    vector: [0.6, 0.8, 0, 0, 0, 0, 0, 0],
    relevantLabels: ["s1/f2/c0", "s1/f2/c7"],
  },
];

function eligibleChunks(
  chunks: FixtureChunk[],
  scope: QuerySpec["scope"],
): FixtureChunk[] {
  return chunks.filter((chunk) => {
    if (chunk.sessionId !== scope.sessionId) return false;
    if (scope.fileId !== undefined && chunk.fileId !== scope.fileId)
      return false;
    return true;
  });
}

function baselineTop(
  query: QuerySpec,
  chunks: FixtureChunk[],
  limit = TOP_K,
): ScoredChunk[] {
  const eligible = eligibleChunks(chunks, query.scope);
  const scored: ScoredChunk[] = eligible.map((chunk) => ({
    chunk,
    sim: cosineSimilarity(query.vector, chunk.embedding),
  }));
  scored.sort(stableCompare);
  return scored.slice(0, limit);
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[index];
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function topIds(top: ScoredChunk[]): string[] {
  return top.map((entry) => entry.chunk.id);
}

function neighborSignature(top: ScoredChunk[]): string {
  return top
    .map((entry) => `${entry.chunk.fileId}:${entry.chunk.idx}`)
    .join("|");
}

function overlapRatio(a: string[], b: string[]): number {
  if (b.length === 0) return 1;
  const bSet = new Set(b);
  return a.filter((id) => bSet.has(id)).length / b.length;
}

interface DbModeOptions {
  outPath: string;
  sessionId?: string;
  fileId?: string;
  k: number;
  runs: number;
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) total += await dirSize(p);
      else if (e.isFile()) {
        try {
          total += (await stat(p)).size;
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
  return total;
}

async function runDbMode(opts: DbModeOptions): Promise<void> {
  const mongoose = (await import("mongoose")).default;
  const { env } = await import("../src/config/env.js");
  const { ChunkModel } = await import("../src/models/Chunk.js");
  const { ChunkVectorModel } = await import("../src/models/ChunkVector.js");
  const { turboVecLookup, getShadowStats } = await import(
    "../src/services/rag/vectorStore.js"
  );

  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI required for --mode=db");

  await mongoose.connect(uri);
  try {
    let sessionId: InstanceType<typeof mongoose.Types.ObjectId>;
    if (opts.sessionId) {
      sessionId = new mongoose.Types.ObjectId(opts.sessionId);
    } else {
      const found = (await ChunkModel.findOne({
        sessionId: { $exists: true },
        embeddingModel: env.EMBEDDING_MODEL,
        embedding: { $exists: true },
      })
        .select({ sessionId: 1 })
        .lean()) as unknown as { sessionId?: InstanceType<typeof mongoose.Types.ObjectId> } | null;
      if (!found?.sessionId) throw new Error("no session-scoped chunks");
      sessionId = found.sessionId;
    }

    const filter: Record<string, unknown> = { sessionId };
    if (opts.fileId) filter.fileId = new mongoose.Types.ObjectId(opts.fileId);

    const cvRows = (await ChunkVectorModel.find({
      ...filter,
      embeddingModel: env.EMBEDDING_MODEL,
      dimension: env.EMBEDDING_DIM,
    })
      .select({ chunkId: 1, fileId: 1, idx: 1, embedding: 1 })
      .lean()) as unknown as Array<{
      chunkId: InstanceType<typeof mongoose.Types.ObjectId>;
      fileId: InstanceType<typeof mongoose.Types.ObjectId>;
      idx: number;
      embedding: number[];
    }>;
    const legacyRows = (await ChunkModel.find({
      ...filter,
      embeddingModel: env.EMBEDDING_MODEL,
      embedding: { $exists: true },
    })
      .select({ _id: 1, fileId: 1, idx: 1, embedding: 1 })
      .lean()) as unknown as Array<{
      _id: InstanceType<typeof mongoose.Types.ObjectId>;
      fileId: InstanceType<typeof mongoose.Types.ObjectId>;
      idx: number;
      embedding: number[];
    }>;

    const byChunk = new Map<
      string,
      {
        fileId: InstanceType<typeof mongoose.Types.ObjectId>;
        idx: number;
        embedding: number[];
      }
    >();
    for (const r of cvRows) {
      if (Array.isArray(r.embedding) && r.embedding.length === env.EMBEDDING_DIM) {
        byChunk.set(String(r.chunkId), {
          fileId: r.fileId,
          idx: r.idx,
          embedding: r.embedding,
        });
      }
    }
    for (const r of legacyRows) {
      const key = String(r._id);
      if (byChunk.has(key)) continue;
      if (Array.isArray(r.embedding) && r.embedding.length === env.EMBEDDING_DIM) {
        byChunk.set(key, {
          fileId: r.fileId,
          idx: r.idx,
          embedding: r.embedding,
        });
      }
    }
    if (byChunk.size === 0) throw new Error("no eligible vectors");

    const entries = [...byChunk.entries()].sort(([idA, a], [idB, b]) =>
      a.idx !== b.idx ? a.idx - b.idx : idA.localeCompare(idB),
    );
    const queryChunkId = entries[0][0];
    const queryVec = entries[0][1].embedding;

    // Oracle: exact cosine over all eligible chunks, deterministic tie-break.
    const scored: Array<{
      chunkId: string;
      fileId: string;
      idx: number;
      sim: number;
    }> = [];
    for (const [chunkId, entry] of byChunk) {
      scored.push({
        chunkId,
        fileId: String(entry.fileId),
        idx: entry.idx,
        sim: cosineSimilarity(queryVec, entry.embedding),
      });
    }
    scored.sort(
      (a, b) =>
        b.sim - a.sim ||
        a.fileId.localeCompare(b.fileId) ||
        a.idx - b.idx ||
        a.chunkId.localeCompare(b.chunkId),
    );
    const oracleTop = scored.slice(0, opts.k);

    const primaryLatencies: number[] = [];
    const turboLatencies: number[] = [];
    const primaryResults: Array<Array<{ chunkId: string }>> = [];
    const turboResults: Array<Array<{ chunkId: string; sim: number }>> = [];
    let turboErrors = 0;
    let turboTimeouts = 0;
    let turboUnsupported = 0;
    let rerankCostSum = 0;
    let rerankCountSum = 0;

    for (let i = 0; i < opts.runs; i += 1) {
      const pStart = performance.now();
      const primaryNow = oracleTop.slice(0, opts.k).map((r) => ({
        chunkId: r.chunkId,
      }));
      primaryLatencies.push(performance.now() - pStart);
      primaryResults.push(primaryNow);

      const tStart = performance.now();
      try {
        const outcome = await turboVecLookup(queryVec, filter, opts.k);
        turboLatencies.push(performance.now() - tStart);
        if (outcome.metadata.error) turboErrors += 1;
        if (outcome.metadata.timedOut) turboTimeouts += 1;
        if (!outcome.metadata.filterMapped) turboUnsupported += 1;
        rerankCostSum += outcome.metadata.rerankCostMs;
        rerankCountSum += outcome.metadata.rerankCount;
        turboResults.push(
          outcome.results.map((r) => ({
            chunkId: String(r.chunkId),
            sim: r.sim,
          })),
        );
      } catch {
        turboLatencies.push(performance.now() - tStart);
        turboResults.push([]);
        turboErrors += 1;
      }
    }

    let overlapSum = 0;
    for (let i = 0; i < opts.runs; i += 1) {
      const pSet = new Set(primaryResults[i].slice(0, opts.k).map((r) => r.chunkId));
      const tTop = turboResults[i].slice(0, opts.k);
      overlapSum += tTop.filter((r) => pSet.has(r.chunkId)).length;
    }
    const overlapAtK = overlapSum / (opts.runs * opts.k);

    const oracleIds = new Set(oracleTop.map((r) => r.chunkId));
    let recallSum = 0;
    for (let i = 0; i < opts.runs; i += 1) {
      const turboIds = new Set(turboResults[i].map((r) => r.chunkId));
      const hit = [...oracleIds].filter((id) => turboIds.has(id)).length;
      recallSum += oracleIds.size === 0 ? 0 : hit / oracleIds.size;
    }
    const recallVsOracle = recallSum / opts.runs;

    const rss = process.memoryUsage().rss;
    const dataDir = process.env.TURBOVEC_DATA_DIR ?? "";
    const diskBytes = dataDir ? await dirSize(dataDir) : 0;

    const report = {
      schema: "evalTurboVec.phase4.v1",
      phase: "4",
      mode: "db",
      generatedAt: new Date().toISOString(),
      dataKind: "actual-db",
      sessionId: String(sessionId),
      fileId: opts.fileId ?? null,
      embeddingModel: env.EMBEDDING_MODEL,
      dimension: env.EMBEDDING_DIM,
      k: opts.k,
      runs: opts.runs,
      eligibleChunks: byChunk.size,
      queryChunkId,
      oracleTop: oracleTop.map((r) => ({ chunkId: r.chunkId, sim: r.sim })),
      metrics: {
        overlapAtK,
        recallVsOracle,
        p50PrimaryMs: percentile(primaryLatencies, 50),
        p95PrimaryMs: percentile(primaryLatencies, 95),
        p50TurboMs: percentile(turboLatencies, 50),
        p95TurboMs: percentile(turboLatencies, 95),
        turboErrors,
        turboTimeouts,
        turboUnsupportedFilters: turboUnsupported,
        rerankCostMsAvg:
          opts.runs === 0 ? 0 : rerankCostSum / opts.runs,
        rerankCountAvg: opts.runs === 0 ? 0 : rerankCountSum / opts.runs,
        rssBytes: rss,
        diskBytes,
      },
      shadowStats: getShadowStats(),
      note:
        "Primary here is an exact-cosine oracle over the same snapshot as MongoVectorStore (equal for corpora below RAG_VECTOR_SCAN_LIMIT). TurboVec is queried via turboVecLookup with the same filter, no additional embedding call. Overlap and recall are reported separately.",
    };

    await mkdir(dirname(opts.outPath), { recursive: true });
    await writeFile(opts.outPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      JSON.stringify(
        { mode: "written", path: opts.outPath, summary: report.metrics },
        null,
        2,
      ),
    );
  } finally {
    await mongoose.disconnect();
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      mode: { type: "string" },
      session: { type: "string" },
      file: { type: "string" },
      k: { type: "string" },
      runs: { type: "string" },
    },
  });

  const outPath = resolve(values.out ?? DEFAULT_OUT);
  const mode = values.mode ?? "fixture";
  if (mode === "db") {
    await runDbMode({
      outPath,
      ...(values.session ? { sessionId: values.session } : {}),
      ...(values.file ? { fileId: values.file } : {}),
      k: values.k ? Number.parseInt(values.k, 10) : 6,
      runs: values.runs ? Number.parseInt(values.runs, 10) : 20,
    });
    return;
  }
  const chunks = buildFixture();

  const allLatencies: number[] = [];
  const perQuery: Array<Record<string, unknown>> = [];
  let deterministic = true;

  for (const query of QUERIES) {
    if (query.vector.length !== DIM) {
      throw new Error(`query vector dimension mismatch: ${query.id}`);
    }

    const eligible = eligibleChunks(chunks, query.scope);
    const eligibleIds = new Set(eligible.map((chunk) => chunk.id));

    // Warmup terpisah: tidak masuk metrik latency.
    for (let i = 0; i < WARMUP_RUNS; i += 1) {
      baselineTop(query, chunks);
    }

    const latencies: number[] = [];
    let lastTop: ScoredChunk[] = [];

    for (let i = 0; i < MEASURED_RUNS; i += 1) {
      const t0 = performance.now();
      lastTop = baselineTop(query, chunks);
      latencies.push(performance.now() - t0);
    }

    allLatencies.push(...latencies);

    const repeatA = topIds(baselineTop(query, chunks));
    const repeatB = topIds(baselineTop(query, chunks));
    if (repeatA.join("|") !== repeatB.join("|")) deterministic = false;

    const oracleTop = baselineTop(query, chunks);
    const oracleIds = topIds(oracleTop);
    const baselineIds = topIds(lastTop);

    const relevantSet = new Set(query.relevantLabels);
    const relevantRetrieved = baselineIds.filter((id) => relevantSet.has(id));
    const hitAt6 = relevantRetrieved.length > 0;
    const recallAt6 =
      query.relevantLabels.length === 0
        ? 1
        : relevantRetrieved.length / query.relevantLabels.length;

    const outOfScope = baselineIds.filter((id) => !eligibleIds.has(id));

    perQuery.push({
      queryId: query.id,
      scope: query.scope,
      queryVector: query.vector,
      relevantLabels: query.relevantLabels,
      eligibleCount: eligible.length,
      returnedCount: baselineIds.length,
      baselineTopChunkIds: baselineIds,
      oracleTopChunkIds: oracleIds,
      neighborSignature: neighborSignature(lastTop),
      metrics: {
        hitAt6,
        recallAt6,
        oracleOverlapAt6: overlapRatio(baselineIds, oracleIds),
        relevantRetrieved,
        outOfScopeIds: outOfScope,
      },
      latency: {
        warmupRuns: WARMUP_RUNS,
        measuredRuns: MEASURED_RUNS,
        p50Ms: percentile(latencies, 50),
        p95Ms: percentile(latencies, 95),
      },
    });
  }

  const byId = new Map(perQuery.map((entry) => [String(entry.queryId), entry]));
  const sigS1F1 = byId.get("q-s1-f1")?.neighborSignature;
  const sigS2F1 = byId.get("q-s2-f1")?.neighborSignature;
  const identicalNeighborsAcrossSessions =
    typeof sigS1F1 === "string" &&
    typeof sigS2F1 === "string" &&
    sigS1F1 === sigS2F1;

  const allOutOfScope = perQuery.flatMap((entry) => {
    const metrics = entry.metrics as { outOfScopeIds?: string[] };
    return metrics.outOfScopeIds ?? [];
  });

  const queriesWithFewerThanTopK = perQuery.filter(
    (entry) => Number(entry.returnedCount) < TOP_K,
  ).length;

  const hitNumerator = perQuery.filter(
    (entry) => (entry.metrics as { hitAt6?: boolean }).hitAt6 === true,
  ).length;
  const recallValues = perQuery.map((entry) =>
    Number((entry.metrics as { recallAt6?: number }).recallAt6 ?? 0),
  );
  const oracleOverlapValues = perQuery.map((entry) =>
    Number(
      (entry.metrics as { oracleOverlapAt6?: number }).oracleOverlapAt6 ?? 0,
    ),
  );

  const report = {
    schema: "evalTurboVec.phase1.v1",
    phase: "1",
    status: "measured",
    generatedAt: new Date().toISOString(),
    dataKind: "synthetic-fixture",
    actualStore: {
      used: false,
      reason:
        "Phase 1 lokal hanya memakai fixture sintetis; tidak membuka DB user/test.",
    },
    baseline: {
      mode: "exact-cosine-oracle",
      topK: TOP_K,
      warmupRuns: WARMUP_RUNS,
      measuredRuns: MEASURED_RUNS,
      queryCount: QUERIES.length,
      tieBreak: "sim desc, fileId asc, idx asc, chunkId asc",
      corpusEligibleRule:
        "sessionId wajib sama; fileId opsional harus sama; hanya chunk eligible yang dihitung.",
    },
    fixture: {
      dimension: DIM,
      sessions: ["s1", "s2"],
      filesPerSession: ["f1", "f2", "f3"],
      totalChunks: chunks.length,
      description:
        "Dua sesi dengan struktur file dan embedding identik; f1 hanya 3 chunk sehingga top-6 < 6.",
    },
    metrics: {
      queryCount: QUERIES.length,
      hitAt6: {
        value: hitNumerator / QUERIES.length,
        numerator: hitNumerator,
        denominator: QUERIES.length,
      },
      meanRecallAt6: mean(recallValues),
      meanOracleOverlapAt6: mean(oracleOverlapValues),
      p50LatencyMs: percentile(allLatencies, 50),
      p95LatencyMs: percentile(allLatencies, 95),
      queriesWithFewerThanTopK,
    },
    validation: {
      deterministic,
      identicalNeighborsAcrossSessions,
      noOutOfScopeIds: allOutOfScope.length === 0,
      outOfScopeIds: allOutOfScope,
      fewerThanTopKObserved: queriesWithFewerThanTopK > 0,
    },
    queries: perQuery,
    phase4Comparison: {
      comparable: true,
      note: "Phase 6C memakai vektor basis dan sim > 0.5 untuk hit; angka Phase 1 ini adalah oracle exact-cosine berlabel, bukan ground truth kualitas.",
    },
  };

  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`);

  console.log(
    JSON.stringify(
      {
        mode: "written",
        path: outPath,
        dataKind: report.dataKind,
        metrics: report.metrics,
        validation: report.validation,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
