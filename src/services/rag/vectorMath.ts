import type { Types } from "mongoose";

export interface VectorCandidate {
  chunkId: Types.ObjectId;
  fileId: Types.ObjectId;
  idx: number;
  embedding?: number[];
}

export interface ScoredVector {
  chunkId: Types.ObjectId;
  fileId: Types.ObjectId;
  idx: number;
  sim: number;
  source: "vector" | "legacy";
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

export function scoreVectorCandidates(
  queryVec: number[],
  candidates: VectorCandidate[],
  expectedDim: number,
  source: "vector" | "legacy",
): ScoredVector[] {
  if (queryVec.length !== expectedDim) return [];

  const scored: ScoredVector[] = [];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate.embedding)) continue;
    if (candidate.embedding.length !== expectedDim) continue;
    if (candidate.embedding.some((n) => !Number.isFinite(n))) continue;

    scored.push({
      chunkId: candidate.chunkId,
      fileId: candidate.fileId,
      idx: candidate.idx,
      sim: cosineSimilarity(queryVec, candidate.embedding),
      source,
    });
  }
  return scored;
}

export function estimateVectorBytes(count: number, dim: number): number {
  return count * dim * 8;
}
