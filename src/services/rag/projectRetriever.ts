import { Types } from "mongoose";
import { ChunkModel } from "../../models/Chunk.js";
import { FileDocModel } from "../../models/FileDoc.js";
import type { RetrievedChunk } from "./types.js";

const FALLBACK_SHORT_CHARS = 4_000;
const MAX_TERMS = 12;
const EXPLICIT_FALLBACK_CHUNKS = 3;

const STOPWORDS = new Set([
  "apa",
  "apakah",
  "yang",
  "dan",
  "atau",
  "di",
  "ke",
  "dari",
  "untuk",
  "dengan",
  "pada",
  "dalam",
  "ini",
  "itu",
  "adalah",
  "berapa",
  "bagaimana",
  "tolong",
  "cari",
  "jelaskan",
  "sebutkan",
]);

interface ProjectFile {
  _id: Types.ObjectId;
  name: string;
  extract?: { chars?: number };
}

interface RawChunk {
  _id: Types.ObjectId;
  fileId: Types.ObjectId;
  idx: number;
  text: string;
}

function normalize(s: string): string {
  return s.toLowerCase().trim();
}

function matchExplicitFiles(
  question: string,
  files: ProjectFile[],
): ProjectFile[] {
  const q = normalize(question);
  const matched: ProjectFile[] = [];
  for (const f of files) {
    const name = normalize(f.name);
    const base = name.replace(/\.[^.]+$/, "");
    if (!name) continue;
    if (q.includes(name) || (base.length >= 3 && q.includes(base))) {
      matched.push(f);
    }
  }
  return matched.sort((a, b) => b.name.length - a.name.length);
}

function buildSearchText(question: string, matched: ProjectFile[]): string {
  let q = normalize(question);
  for (const f of matched) {
    const name = normalize(f.name);
    const base = name.replace(/\.[^.]+$/, "");
    for (const token of [name, base]) {
      if (token) q = q.split(token).join(" ");
    }
  }
  const terms = q
    .replace(/[^a-z0-9_]+/gi, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  return [...new Set(terms)].slice(0, MAX_TERMS).join(" ");
}

async function textSearch(
  projectId: Types.ObjectId,
  fileIds: Types.ObjectId[],
  searchText: string,
  limit: number,
): Promise<RawChunk[]> {
  if (!searchText) return [];
  try {
    return (await ChunkModel.find(
      {
        projectId,
        fileId: { $in: fileIds },
        $text: { $search: searchText },
      },
      { score: { $meta: "textScore" } },
    )
      .select({ fileId: 1, idx: 1, text: 1 })
      .sort({ score: { $meta: "textScore" } })
      .limit(limit)
      .lean()) as unknown as RawChunk[];
  } catch {
    return [];
  }
}

async function firstChunks(
  projectId: Types.ObjectId,
  fileIds: Types.ObjectId[],
  limit: number,
  maxIdx?: number,
): Promise<RawChunk[]> {
  const filter: Record<string, unknown> = {
    projectId,
    fileId: { $in: fileIds },
  };
  if (maxIdx !== undefined) filter.idx = { $lt: maxIdx };
  return (await ChunkModel.find(filter)
    .select({ fileId: 1, idx: 1, text: 1 })
    .sort({ fileId: 1, idx: 1 })
    .limit(limit)
    .lean()) as unknown as RawChunk[];
}

async function initialChunks(
  projectId: Types.ObjectId,
  fileIds: Types.ObjectId[],
  limit: number,
): Promise<RawChunk[]> {
  const rows = (await ChunkModel.find({
    projectId,
    fileId: { $in: fileIds },
    idx: 0,
  })
    .select({ fileId: 1, idx: 1, text: 1 })
    .sort({ fileId: 1 })
    .limit(limit)
    .lean()) as unknown as RawChunk[];
  if (rows.length > 0) return rows;
  return firstChunks(projectId, fileIds, limit);
}

function toRetrieved(
  rows: RawChunk[],
  nameById: Map<string, string>,
): RetrievedChunk[] {
  return rows.map((r, i) => ({
    chunkId: String(r._id),
    fileId: String(r.fileId),
    fileName: nameById.get(String(r.fileId)) ?? "unknown",
    idx: r.idx,
    text: r.text,
    rrf: 1 / (i + 1),
    source: "text",
  }));
}

export async function retrieveProjectChunks(input: {
  userId: Types.ObjectId;
  projectId: Types.ObjectId;
  question: string;
  topK: number;
  signal?: AbortSignal;
}): Promise<RetrievedChunk[]> {
  if (input.signal?.aborted) return [];

  const files = (await FileDocModel.find({
    userId: input.userId,
    projectId: input.projectId,
    origin: "upload",
    status: "ready",
    extract: { $exists: true },
    "extract.chars": { $gt: 0 },
    kind: { $exists: false },
  })
    .select({ _id: 1, name: 1, extract: 1 })
    .lean()) as unknown as ProjectFile[];

  if (files.length === 0) return [];

  const fileIds = files.map((f) => f._id);
  const nameById = new Map(files.map((f) => [String(f._id), f.name]));
  const explicit = matchExplicitFiles(input.question, files);
  const searchText = buildSearchText(input.question, explicit);

  let rows: RawChunk[] = [];

  if (explicit.length > 0) {
    const ids = explicit.map((f) => f._id);
    rows = await textSearch(input.projectId, ids, searchText, input.topK);
    if (rows.length === 0) {
      rows = await firstChunks(
        input.projectId,
        ids,
        input.topK,
        EXPLICIT_FALLBACK_CHUNKS,
      );
    }
  } else {
    rows = await textSearch(input.projectId, fileIds, searchText, input.topK);
    if (rows.length === 0) {
      const short = files
        .filter(
          (f) =>
            (f.extract?.chars ?? Number.POSITIVE_INFINITY) <=
            FALLBACK_SHORT_CHARS,
        )
        .map((f) => f._id);
      const pool = short.length > 0 ? short : fileIds;
      rows = await initialChunks(input.projectId, pool, input.topK);
    }
  }

  const seen = new Set<string>();
  const unique = rows.filter((r) => {
    const id = String(r._id);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });

  return toRetrieved(unique.slice(0, input.topK), nameById);
}

export function mergeProjectEvidence(
  base: RetrievedChunk[],
  project: RetrievedChunk[],
  topK: number,
): RetrievedChunk[] {
  const seen = new Set(base.map((c) => c.chunkId));
  const merged = [...base];
  for (const c of project) {
    if (seen.has(c.chunkId)) continue;
    seen.add(c.chunkId);
    merged.push(c);
  }
  const cap = Math.max(topK, Math.min(merged.length, topK * 2));
  return merged.slice(0, cap);
}
