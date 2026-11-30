// src/services/worker/failures.ts
import { GenerationJobModel } from "../../models/GenerationJob.js";
import { SummaryJobModel } from "../../models/SummaryJob.js";
import { FileDocModel } from "../../models/FileDoc.js";

export interface FailedJobRow {
  worker: "generation" | "summary" | "ingest" | "embed";
  id: string;
  status: string;
  attempts: number;
  errorCode: string | null;
  errorClass: string | null;
  refunded?: boolean;
  finishedAt: string | null;
  updatedAt: string;
}

export async function listFailedJobs(limit = 100): Promise<{
  items: FailedJobRow[];
  counts: Record<string, number>;
}> {
  const [gen, sum, files] = await Promise.all([
    GenerationJobModel.find({ status: "failed" })
      .sort({ finishedAt: -1 })
      .limit(limit)
      .select({
        _id: 1,
        status: 1,
        attempts: 1,
        error: 1,
        refunded: 1,
        lastErrorClass: 1,
        finishedAt: 1,
        updatedAt: 1,
      })
      .lean(),
    SummaryJobModel.find({ status: "failed" })
      .sort({ finishedAt: -1 })
      .limit(limit)
      .select({
        _id: 1,
        status: 1,
        attempts: 1,
        error: 1,
        lastErrorClass: 1,
        finishedAt: 1,
        updatedAt: 1,
      })
      .lean(),
    FileDocModel.find({
      $or: [{ status: "failed" }, { indexStatus: "failed" }],
    })
      .sort({ updatedAt: -1 })
      .limit(limit)
      .select({
        _id: 1,
        status: 1,
        indexStatus: 1,
        ingestAttempts: 1,
        embedAttempts: 1,
        error: 1,
        lastErrorClass: 1,
        updatedAt: 1,
      })
      .lean(),
  ]);

  const items: FailedJobRow[] = [];

  for (const j of gen) {
    items.push({
      worker: "generation",
      id: String(j._id),
      status: j.status,
      attempts: j.attempts ?? 0,
      errorCode: j.error?.code ?? null,
      errorClass: j.lastErrorClass ?? null,
      refunded: j.refunded ?? false,
      finishedAt: j.finishedAt ? j.finishedAt.toISOString() : null,
      updatedAt: j.updatedAt.toISOString(),
    });
  }
  for (const j of sum) {
    items.push({
      worker: "summary",
      id: String(j._id),
      status: j.status,
      attempts: j.attempts ?? 0,
      errorCode: j.error?.code ?? null,
      errorClass: j.lastErrorClass ?? null,
      finishedAt: j.finishedAt ? j.finishedAt.toISOString() : null,
      updatedAt: j.updatedAt.toISOString(),
    });
  }
  for (const f of files) {
    const ingestFailed = f.status === "failed";
    const embedFailed = f.indexStatus === "failed";
    if (ingestFailed) {
      items.push({
        worker: "ingest",
        id: String(f._id),
        status: f.status,
        attempts: f.ingestAttempts ?? 0,
        errorCode: typeof f.error === "string" ? f.error : null,
        errorClass: f.lastErrorClass ?? null,
        finishedAt: null,
        updatedAt: f.updatedAt.toISOString(),
      });
    }
    if (embedFailed) {
      items.push({
        worker: "embed",
        id: String(f._id),
        status: f.indexStatus ?? "failed",
        attempts: f.embedAttempts ?? 0,
        errorCode: null,
        errorClass: f.lastErrorClass ?? null,
        finishedAt: null,
        updatedAt: f.updatedAt.toISOString(),
      });
    }
  }

  items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const counts: Record<string, number> = {
    generation: 0,
    summary: 0,
    ingest: 0,
    embed: 0,
  };
  for (const item of items) counts[item.worker] += 1;

  return { items: items.slice(0, limit), counts };
}
