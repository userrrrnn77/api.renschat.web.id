// scripts/syncTurboVec.ts
//
// Phase 3 — backfill, reconcile, dan resume indeks TurboVec lokal.
//
// Sumber data (authoritative):
//   Utama: ChunkVector.{ embeddingModel, dimension } harus cocok env.
//   Legacy: Chunk.embedding hanya jika Chunk.embeddingModel juga cocok;
//           tidak pernah menebak model.
//   Dedup per chunkId: ChunkVector menang.
//
// Freshness:
//   - File harus ada di Mongo (FileDoc) dan status "ready".
//   - Setiap ChunkVector.chunkId harus punya Chunk dengan idx yang sama.
//   - Jika freshness tidak bisa dibuktikan (file_missing, chunk_missing,
//     idx_mismatch, file_status_*), file ditandai not-ready. Pada --apply
//     (default) shard lama di sidecar di-drop, sehingga pembaca (fase
//     berikutnya) jatuh ke store Mongo lama.
//   - Sebelum publish, versi file (count + max updatedAt Chunk/ChunkVector)
//     di-cek ulang; jika drift, publish dilewati (next run akan menangani).
//
// Jalur write/delete aktual yang dimirror (tidak dimodifikasi di fase ini):
//   - src/services/ingest/embedder.ts
//       → ChunkVectorModel.updateOne(...)  (setelah embedding)
//   - src/services/ingest/chunkReconcile.ts
//       → ChunkVectorModel.deleteMany(...) (text berubah / chunk dihapus)
//   - src/services/deletion/index.ts
//       → ChunkVectorModel.deleteMany(...) (hapus user / sesi)
//   - src/controllers/filesController.ts (deleteFile)
//       → deleteFileDoc(...) → menghapus File + Chunk; ChunkVector cascade.
//
// Kegagalan sidecar TIDAK menggagalkan ingest Mongo: skrip ini proses
// terpisah; kegagalan hanya dilaporkan dan Mongo tidak disentuh.
//
// Usage (dari root backend):
//   bun run scripts/syncTurboVec.ts --dry-run --checkpoint=ops/eval/turbovec-sync.json
//   bun run scripts/syncTurboVec.ts --apply   --checkpoint=ops/eval/turbovec-sync.json
//   bun run scripts/syncTurboVec.ts --apply --reconcile --checkpoint=ops/eval/turbovec-sync.json
//   bun run scripts/syncTurboVec.ts --apply --resume-from=<sessionId> --checkpoint=...
//   bun run scripts/syncTurboVec.ts --apply --session=<id> --file=<id>
//
// Flags:
//   --dry-run       default; bandingkan saja, tidak menulis
//   --apply         tulis replace_shard
//   --reconcile     dengan --apply: drop shard stale / orphan di sidecar
//   --force         abaikan skip-check (count+dim) dan publish ulang
//   --no-lock       lewati advisory lock (untuk uji paralel)
//   --batch=<n>     session page size (default 50)
//   --checkpoint=P  tulis checkpoint JSON setelah tiap halaman
//   --resume-from=C lanjut dari sessionId C (cursor)
//   --session=<id>  scope ke satu sesi
//   --file=<id>     scope ke satu file (butuh --session atau di-resolve)
//   --verbose       log per-file

import { parseArgs } from "node:util";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import mongoose, { Types } from "mongoose";
import { env } from "../src/config/env.js";
import { ChunkModel } from "../src/models/Chunk.js";
import { ChunkVectorModel } from "../src/models/ChunkVector.js";
import { FileDocModel } from "../src/models/FileDoc.js";
import { SessionModel } from "../src/models/Session.js";
import {
  getTurboVecClient,
  type TurboVecClient,
} from "../src/services/rag/turboVecClient.js";

interface Args {
  apply: boolean;
  reconcile: boolean;
  force: boolean;
  noLock: boolean;
  verbose: boolean;
  continueFromCheckpoint: boolean;
  batch: number;
  checkpointPath?: string;
  resumeFrom?: string;
  sessionId?: string;
  fileId?: string;
}

function parseCli(): Args {
  const { values } = parseArgs({
    options: {
      "dry-run": { type: "boolean" },
      apply: { type: "boolean" },
      reconcile: { type: "boolean" },
      force: { type: "boolean" },
      "no-lock": { type: "boolean" },
      verbose: { type: "boolean" },
      continue: { type: "boolean" },
      batch: { type: "string" },
      checkpoint: { type: "string" },
      "resume-from": { type: "string" },
      session: { type: "string" },
      file: { type: "string" },
    },
  });
  const batch = values.batch
    ? Math.max(1, Number.parseInt(values.batch, 10) || 50)
    : 50;
  return {
    apply: Boolean(values.apply),
    reconcile: Boolean(values.reconcile),
    force: Boolean(values.force),
    noLock: Boolean(values["no-lock"]),
    verbose: Boolean(values.verbose),
    continueFromCheckpoint: Boolean(values.continue),
    batch,
    ...(values.checkpoint
      ? { checkpointPath: resolve(values.checkpoint) }
      : {}),
    ...(values["resume-from"] ? { resumeFrom: values["resume-from"] } : {}),
    ...(values.session ? { sessionId: values.session } : {}),
    ...(values.file ? { fileId: values.file } : {}),
  };
}

interface ExpectedShard {
  sessionId: string;
  fileId: string;
  chunkIds: string[];
  idx: number[];
  vectors: number[][];
  count: number;
  dim: number;
  version: string;
}

type ProcessStatus =
  | "applied"
  | "skipped"
  | "not-ready"
  | "error"
  | "would-apply"
  | "would-drop";

interface FileResult {
  status: ProcessStatus;
  reason: string;
}

interface Checkpoint {
  schema: "syncTurboVec.checkpoint.v1";
  sessionCursor: string | null;
  sessionProcessed: number;
  filesSeen: number;
  applied: number;
  skipped: number;
  notReady: number;
  dropped: number;
  errors: number;
  updatedAt: string;
}

// ── Lock ─────────────────────────────────────────────────────
async function acquireLock(lockPath: string): Promise<() => Promise<void>> {
  const tryCreate = async (): Promise<void> => {
    await writeFile(lockPath, String(process.pid), { flag: "wx" });
  };
  try {
    await tryCreate();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const existingPid = Number(
      (await readFile(lockPath, "utf8").catch(() => "0")).trim(),
    );
    let alive = false;
    if (Number.isFinite(existingPid) && existingPid > 0) {
      try {
        process.kill(existingPid, 0);
        alive = true;
      } catch {
        alive = false;
      }
    }
    if (alive) {
      throw new Error(
        `another sync is running (pid=${existingPid}); lock at ${lockPath}`,
      );
    }
    await rm(lockPath, { force: true });
    await tryCreate();
  }
  return async () => {
    try {
      await rm(lockPath, { force: true });
    } catch {
      // ignore
    }
  };
}

// ── Version marker (drift detection) ─────────────────────────
async function fileVersion(
  sessionId: Types.ObjectId,
  fileId: Types.ObjectId,
): Promise<string> {
  const cv = await ChunkVectorModel.aggregate<{
    count: number;
    max: Date | null;
  }>([
    { $match: { sessionId, fileId } },
    { $group: { _id: null, count: { $sum: 1 }, max: { $max: "$updatedAt" } } },
  ]);
  const ch = await ChunkModel.aggregate<{ count: number; max: Date | null }>([
    { $match: { sessionId, fileId } },
    { $group: { _id: null, count: { $sum: 1 }, max: { $max: "$updatedAt" } } },
  ]);
  const cvPart = `${cv[0]?.count ?? 0}:${cv[0]?.max?.getTime() ?? 0}`;
  const chPart = `${ch[0]?.count ?? 0}:${ch[0]?.max?.getTime() ?? 0}`;
  const digest = createHash("sha1").update(`${cvPart}|${chPart}`).digest("hex");
  return digest.slice(0, 16);
}

// ── Expected shard from Mongo ────────────────────────────────
async function buildExpectedShard(
  sessionId: Types.ObjectId,
  fileId: Types.ObjectId,
  model: string,
  dim: number,
): Promise<{ shard: ExpectedShard | null; reason: string }> {
  const file = await FileDocModel.findOne({ _id: fileId, sessionId })
    .select({ status: 1 })
    .lean();
  if (!file) return { shard: null, reason: "file_missing" };
  if (file.status !== "ready")
    return { shard: null, reason: `file_status_${file.status}` };

  const cvRows = (await ChunkVectorModel.find({
    fileId,
    sessionId,
    embeddingModel: model,
    dimension: dim,
  })
    .select({ chunkId: 1, idx: 1, embedding: 1, embeddedAt: 1 })
    .lean()) as unknown as Array<{
    chunkId: Types.ObjectId;
    idx: number;
    embedding: number[];
    embeddedAt?: Date;
  }>;

  const byChunk = new Map<
    string,
    { idx: number; embedding: number[]; embeddedAt: number }
  >();
  for (const row of cvRows) {
    if (!Array.isArray(row.embedding) || row.embedding.length !== dim) continue;
    if (row.embedding.some((n) => !Number.isFinite(n))) continue;
    byChunk.set(String(row.chunkId), {
      idx: row.idx,
      embedding: row.embedding,
      embeddedAt: row.embeddedAt?.getTime() ?? 0,
    });
  }

  const legacyRows = (await ChunkModel.find({
    fileId,
    sessionId,
    embeddingModel: model,
    embedding: { $exists: true },
  })
    .select({ _id: 1, idx: 1, embedding: 1, embeddedAt: 1 })
    .lean()) as unknown as Array<{
    _id: Types.ObjectId;
    idx: number;
    embedding: number[];
    embeddedAt?: Date;
  }>;

  for (const row of legacyRows) {
    if (!Array.isArray(row.embedding) || row.embedding.length !== dim) continue;
    if (row.embedding.some((n) => !Number.isFinite(n))) continue;
    const key = String(row._id);
    if (byChunk.has(key)) continue; // ChunkVector wins
    byChunk.set(key, {
      idx: row.idx,
      embedding: row.embedding,
      embeddedAt: row.embeddedAt?.getTime() ?? 0,
    });
  }

  if (byChunk.size === 0) return { shard: null, reason: "no_vectors" };

  const chunkIds = [...byChunk.keys()];
  const liveChunks = (await ChunkModel.find({
    _id: { $in: chunkIds.map((id) => new Types.ObjectId(id)) },
    fileId,
    sessionId,
  })
    .select({ _id: 1, idx: 1 })
    .lean()) as unknown as Array<{ _id: Types.ObjectId; idx: number }>;
  const liveMap = new Map(liveChunks.map((c) => [String(c._id), c.idx]));

  for (const [chunkId, entry] of byChunk) {
    const liveIdx = liveMap.get(chunkId);
    if (liveIdx === undefined) return { shard: null, reason: "chunk_missing" };
    if (liveIdx !== entry.idx) return { shard: null, reason: "idx_mismatch" };
  }

  const entries = [...byChunk.entries()].sort(([idA, a], [idB, b]) =>
    a.idx !== b.idx ? a.idx - b.idx : idA.localeCompare(idB),
  );

  const version = await fileVersion(sessionId, fileId);

  return {
    shard: {
      sessionId: String(sessionId),
      fileId: String(fileId),
      chunkIds: entries.map(([id]) => id),
      idx: entries.map(([, v]) => v.idx),
      vectors: entries.map(([, v]) => v.embedding),
      count: entries.length,
      dim,
      version,
    },
    reason: "ok",
  };
}

async function discoverFileIds(
  sessionId: Types.ObjectId,
  model: string,
  dim: number,
): Promise<string[]> {
  const cv = (await ChunkVectorModel.distinct("fileId", {
    sessionId,
    embeddingModel: model,
    dimension: dim,
  })) as Types.ObjectId[];
  const ch = (await ChunkModel.distinct("fileId", {
    sessionId,
    embeddingModel: model,
    embedding: { $exists: true },
  })) as Types.ObjectId[];
  const set = new Set<string>();
  for (const id of [...cv, ...ch]) set.add(String(id));
  return [...set];
}

// ── Sidecar manifest (read-only) ─────────────────────────────
async function readSidecarManifest(): Promise<Map<
  string,
  { session_id: string; count: number; dim: number; embedding_model: string }
> | null> {
  const dataDir = process.env.TURBOVEC_DATA_DIR;
  if (!dataDir) return null;
  try {
    const raw = await readFile(join(dataDir, "manifest.json"), "utf8");
    const parsed = JSON.parse(raw) as { files?: Record<string, unknown> };
    const out = new Map<
      string,
      {
        session_id: string;
        count: number;
        dim: number;
        embedding_model: string;
      }
    >();
    for (const [fid, rawMeta] of Object.entries(parsed.files ?? {})) {
      const meta = rawMeta as {
        session_id?: string;
        count?: number;
        dim?: number;
        embedding_model?: string;
      };
      if (
        typeof meta.session_id === "string" &&
        typeof meta.count === "number" &&
        typeof meta.dim === "number" &&
        typeof meta.embedding_model === "string"
      ) {
        out.set(fid, {
          session_id: meta.session_id,
          count: meta.count,
          dim: meta.dim,
          embedding_model: meta.embedding_model,
        });
      }
    }
    return out;
  } catch {
    return null;
  }
}

// ── Per-file processing ──────────────────────────────────────
async function processOneFile(
  client: TurboVecClient,
  args: Args,
  sessionId: Types.ObjectId,
  fileId: Types.ObjectId,
): Promise<FileResult> {
  try {
    const built = await buildExpectedShard(
      sessionId,
      fileId,
      env.EMBEDDING_MODEL,
      env.EMBEDDING_DIM,
    );

    if (!built.shard) {
      // Not-ready. Dengan --reconcile --apply: drop shard lama agar pembaca
      // jatuh ke store Mongo. Tanpa itu: biarkan, laporkan sebagai not-ready.
      const sidecar = await readSidecarManifest();
      const present = sidecar?.get(String(fileId));
      if (present && args.apply && args.reconcile) {
        await client.dropShard({
          sessionId: String(sessionId),
          fileId: String(fileId),
        });
        return { status: "applied", reason: `drop:${built.reason}` };
      }
      if (present && args.reconcile && !args.apply) {
        return { status: "would-drop", reason: built.reason };
      }
      return { status: "not-ready", reason: built.reason };
    }

    const shard = built.shard;

    if (!args.force) {
      const sidecar = await client.listFiles({
        sessionId: String(sessionId),
        embeddingModel: env.EMBEDDING_MODEL,
      });
      const match = sidecar.find((f) => f.fileId === String(fileId));
      if (match && match.count === shard.count && match.dim === shard.dim) {
        return { status: "skipped", reason: "count_dim_match" };
      }
    }

    if (!args.apply) {
      return { status: "would-apply", reason: "dry_run" };
    }

    const nowVersion = await fileVersion(sessionId, fileId);
    if (nowVersion !== shard.version) {
      return { status: "not-ready", reason: "drift" };
    }

    await client.replaceShard({
      sessionId: String(sessionId),
      fileId: String(fileId),
      embeddingModel: env.EMBEDDING_MODEL,
      dim: env.EMBEDDING_DIM,
      chunkIds: shard.chunkIds,
      idx: shard.idx,
      vectors: shard.vectors,
    });
    return { status: "applied", reason: "ok" };
  } catch (err) {
    return {
      status: "error",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

// ── Reconcile orphan shards ──────────────────────────────────
async function reconcileOrphans(
  client: TurboVecClient,
  args: Args,
): Promise<{ dropped: number; wouldDrop: number }> {
  const sidecar = await readSidecarManifest();
  if (!sidecar) return { dropped: 0, wouldDrop: 0 };

  let dropped = 0;
  let wouldDrop = 0;
  for (const [fileId, meta] of sidecar) {
    if (
      !Types.ObjectId.isValid(fileId) ||
      !Types.ObjectId.isValid(meta.session_id)
    ) {
      continue;
    }
    const built = await buildExpectedShard(
      new Types.ObjectId(meta.session_id),
      new Types.ObjectId(fileId),
      env.EMBEDDING_MODEL,
      env.EMBEDDING_DIM,
    );
    if (built.shard) continue; // fresh, biarkan
    if (args.apply) {
      try {
        await client.dropShard({
          sessionId: meta.session_id,
          fileId,
        });
        dropped += 1;
      } catch (err) {
        if (args.verbose) {
          console.error(
            JSON.stringify({
              event: "drop_error",
              fileId,
              reason: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      }
    } else {
      wouldDrop += 1;
    }
  }
  return { dropped, wouldDrop };
}

// ── Checkpoint ───────────────────────────────────────────────
async function readCheckpoint(path: string): Promise<Checkpoint | null> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as { schema?: string };
    if (parsed.schema !== "syncTurboVec.checkpoint.v1") return null;
    return parsed as Checkpoint;
  } catch {
    return null;
  }
}

async function writeCheckpoint(path: string, cp: Checkpoint): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(cp, null, 2) + "\n");
}

// ── Main ─────────────────────────────────────────────────────
async function main(): Promise<void> {
  const args = parseCli();
  const client = getTurboVecClient();

  if (client.mode === "off") {
    console.error(
      JSON.stringify({
        ok: false,
        reason: "TURBOVEC_MODE=off",
        hint: "set TURBOVEC_MODE=shadow|primary + TURBOVEC_SOCKET_PATH=/abs/path",
      }),
    );
    process.exit(2);
  }

  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI is required");

  const lockPath = args.apply
    ? resolve(
        process.env.TURBOVEC_SYNC_LOCK ??
          join(process.env.TURBOVEC_DATA_DIR ?? "/tmp", ".sync.lock"),
      )
    : null;
  const releaseLock =
    lockPath && !args.noLock ? await acquireLock(lockPath) : async () => {};

  await mongoose.connect(uri);
  const startedAt = Date.now();

  try {
    const health = await client.health();
    console.log(
      JSON.stringify({
        event: "health",
        ok: true,
        version: health.version,
        mode: client.mode,
      }),
    );

    // resolve file scope → session scope
    let scopedSession: Types.ObjectId | null = null;
    let scopedFile: Types.ObjectId | null = null;
    if (args.sessionId) {
      if (!Types.ObjectId.isValid(args.sessionId)) {
        throw new Error("invalid --session");
      }
      scopedSession = new Types.ObjectId(args.sessionId);
    }
    if (args.fileId) {
      if (!Types.ObjectId.isValid(args.fileId)) {
        throw new Error("invalid --file");
      }
      scopedFile = new Types.ObjectId(args.fileId);
      if (!scopedSession) {
        const doc = await FileDocModel.findOne({ _id: scopedFile })
          .select({ sessionId: 1 })
          .lean();
        if (!doc?.sessionId) {
          throw new Error("file has no sessionId; cannot infer scope");
        }
        scopedSession = doc.sessionId as Types.ObjectId;
      }
    }

    const checkpoint = args.checkpointPath
      ? await readCheckpoint(args.checkpointPath)
      : null;
    let sessionCursor: Types.ObjectId | null = null;
    let resumedFrom: "explicit" | "checkpoint" | "fresh" = "fresh";
    if (args.resumeFrom) {
      if (!Types.ObjectId.isValid(args.resumeFrom)) {
        throw new Error("invalid --resume-from");
      }
      sessionCursor = new Types.ObjectId(args.resumeFrom);
      resumedFrom = "explicit";
    } else if (args.continueFromCheckpoint) {
      if (!checkpoint?.sessionCursor) {
        throw new Error("--continue but no checkpoint cursor present");
      }
      if (!Types.ObjectId.isValid(checkpoint.sessionCursor)) {
        throw new Error("checkpoint cursor invalid");
      }
      sessionCursor = new Types.ObjectId(checkpoint.sessionCursor);
      resumedFrom = "checkpoint";
    }
    if (resumedFrom !== "fresh") {
      console.log(
        JSON.stringify({
          event: "resume",
          mode: resumedFrom,
          cursor: sessionCursor ? String(sessionCursor) : null,
        }),
      );
    }

    const stats = {
      sessionProcessed: checkpoint?.sessionProcessed ?? 0,
      filesSeen: 0,
      applied: 0,
      skipped: 0,
      notReady: 0,
      dropped: 0,
      errors: 0,
    };

    const account = (res: FileResult): void => {
      if (res.status === "applied") stats.applied += 1;
      else if (res.status === "skipped") stats.skipped += 1;
      else if (res.status === "not-ready") stats.notReady += 1;
      else if (res.status === "error") stats.errors += 1;
    };

    // Iterate sessions
    if (scopedSession) {
      const fileIds = scopedFile
        ? [String(scopedFile)]
        : await discoverFileIds(
            scopedSession,
            env.EMBEDDING_MODEL,
            env.EMBEDDING_DIM,
          );
      for (const fid of fileIds) {
        stats.filesSeen += 1;
        const res = await processOneFile(
          client,
          args,
          scopedSession,
          new Types.ObjectId(fid),
        );
        account(res);
        if (args.verbose) {
          console.log(JSON.stringify({ event: "file", fileId: fid, ...res }));
        }
      }
      stats.sessionProcessed += 1;
    } else {
      for (;;) {
        const query: Record<string, unknown> = {};
        if (sessionCursor) query._id = { $gt: sessionCursor };
        const sessions = (await SessionModel.find(query)
          .select({ _id: 1 })
          .sort({ _id: 1 })
          .limit(args.batch)
          .lean()) as unknown as Array<{ _id: Types.ObjectId }>;
        if (sessions.length === 0) break;

        for (const session of sessions) {
          const fileIds = await discoverFileIds(
            session._id,
            env.EMBEDDING_MODEL,
            env.EMBEDDING_DIM,
          );
          for (const fid of fileIds) {
            stats.filesSeen += 1;
            const res = await processOneFile(
              client,
              args,
              session._id,
              new Types.ObjectId(fid),
            );
            account(res);
            if (args.verbose) {
              console.log(
                JSON.stringify({
                  event: "file",
                  sessionId: String(session._id),
                  fileId: fid,
                  ...res,
                }),
              );
            }
          }
          stats.sessionProcessed += 1;
        }

        sessionCursor = sessions[sessions.length - 1]._id;

        if (args.checkpointPath) {
          await writeCheckpoint(args.checkpointPath, {
            schema: "syncTurboVec.checkpoint.v1",
            sessionCursor: String(sessionCursor),
            sessionProcessed: stats.sessionProcessed,
            filesSeen: stats.filesSeen,
            applied: stats.applied,
            skipped: stats.skipped,
            notReady: stats.notReady,
            dropped: stats.dropped,
            errors: stats.errors,
            updatedAt: new Date().toISOString(),
          });
        }
      }
    }

    let orphanReport = { dropped: 0, wouldDrop: 0 };
    if (args.reconcile) {
      orphanReport = await reconcileOrphans(client, args);
      stats.dropped += orphanReport.dropped;
    }

    // Post-run invariant: sum sidecar counts vs Mongo-eligible unique count.
    const sidecar = await readSidecarManifest();
    let sidecarTotal = 0;
    let sidecarFiles = 0;
    if (sidecar) {
      for (const meta of sidecar.values()) {
        if (
          meta.embedding_model === env.EMBEDDING_MODEL &&
          meta.dim === env.EMBEDDING_DIM
        ) {
          sidecarTotal += meta.count;
          sidecarFiles += 1;
        }
      }
    }

    const scope = await analyzeScope();
    const notes = scopeNotes(scope.breakdown, scope.coverage, sidecarTotal);

    const report = {
      ok: stats.errors === 0,
      phase: "3",
      mode: args.apply ? "apply" : "dry-run",
      reconcile: args.reconcile,
      force: args.force,
      embeddingModel: env.EMBEDDING_MODEL,
      dimension: env.EMBEDDING_DIM,
      sessionProcessed: stats.sessionProcessed,
      filesSeen: stats.filesSeen,
      applied: stats.applied,
      skipped: stats.skipped,
      notReady: stats.notReady,
      dropped: stats.dropped,
      errors: stats.errors,
      orphan: orphanReport,
      sidecar: { files: sidecarFiles, vectors: sidecarTotal },
      scopeCoverage: scope.coverage,
      mongoEligible: {
        inSessions: scope.breakdown.inSessions,
        outOfScope: {
          projectScoped: scope.breakdown.projectScoped,
          orphanedSessions: scope.breakdown.orphanedSessions,
          orphanedNoChunk: scope.breakdown.orphanedNoChunk,
        },
        total: scope.breakdown.total,
      },
      check:
        sidecarFiles === scope.breakdown.inSessions.files &&
        sidecarTotal === scope.breakdown.inSessions.vectors
          ? "ok"
          : "mismatch",
      notes,
      durationMs: Date.now() - startedAt,
      checkpoint: args.checkpointPath ?? null,
      generatedAt: new Date().toISOString(),
    };

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await mongoose.disconnect();
    await releaseLock();
    client.close();
  }
}

interface ScopeCount {
  files: number;
  vectors: number;
}

interface ScopeBreakdown {
  inSessions: ScopeCount;
  projectScoped: ScopeCount;
  orphanedSessions: ScopeCount;
  orphanedNoChunk: ScopeCount;
  total: ScopeCount;
}

type ScopeCoverage =
  | "session"
  | "empty"
  | "project-only"
  | "orphan-only"
  | "mixed";

async function analyzeScope(): Promise<{
  breakdown: ScopeBreakdown;
  coverage: ScopeCoverage;
}> {
  const cvIds = (await ChunkVectorModel.distinct("chunkId", {
    embeddingModel: env.EMBEDDING_MODEL,
    dimension: env.EMBEDDING_DIM,
  })) as Types.ObjectId[];
  const legacy = (await ChunkModel.find({
    embeddingModel: env.EMBEDDING_MODEL,
    embedding: { $exists: true },
  })
    .select({ _id: 1 })
    .lean()) as unknown as Array<{ _id: Types.ObjectId }>;

  const allIds = new Set<string>(cvIds.map(String));
  for (const row of legacy) allIds.add(String(row._id));

  const inSessions = new Set<string>();
  const projectScoped = new Set<string>();
  const orphanedSessions = new Set<string>();
  const orphanedNoChunk = new Set<string>();
  const fileByChunk = new Map<string, string>();

  const ids = [...allIds].map((s) => new Types.ObjectId(s));
  const page = 1000;
  for (let i = 0; i < ids.length; i += page) {
    const slice = ids.slice(i, i + page);
    const chunks = (await ChunkModel.find({ _id: { $in: slice } })
      .select({ _id: 1, fileId: 1, sessionId: 1, projectId: 1 })
      .lean()) as unknown as Array<{
      _id: Types.ObjectId;
      fileId: Types.ObjectId;
      sessionId?: Types.ObjectId;
      projectId?: Types.ObjectId;
    }>;
    const found = new Set<string>();
    const sessIdsToCheck: Types.ObjectId[] = [];
    for (const c of chunks) {
      found.add(String(c._id));
      fileByChunk.set(String(c._id), String(c.fileId));
      if (c.sessionId) sessIdsToCheck.push(c.sessionId);
    }
    const existingSessions =
      sessIdsToCheck.length > 0
        ? ((await SessionModel.find({ _id: { $in: sessIdsToCheck } })
            .select({ _id: 1 })
            .lean()) as Array<{ _id: Types.ObjectId }>)
        : [];
    const existingSet = new Set(existingSessions.map((s) => String(s._id)));
    for (const c of chunks) {
      const cid = String(c._id);
      if (c.projectId) {
        projectScoped.add(cid);
      } else if (c.sessionId && existingSet.has(String(c.sessionId))) {
        inSessions.add(cid);
      } else {
        orphanedSessions.add(cid);
      }
    }
  }

  // ChunkVector tanpa Chunk — fileId dari ChunkVector langsung.
  const noChunkFiles = new Set<string>();
  const noChunkIds = [...allIds]
    .filter((s) => !fileByChunk.has(s))
    .map((s) => new Types.ObjectId(s));
  for (let i = 0; i < noChunkIds.length; i += page) {
    const slice = noChunkIds.slice(i, i + page);
    const rows = (await ChunkVectorModel.find({ chunkId: { $in: slice } })
      .select({ fileId: 1 })
      .lean()) as unknown as Array<{ fileId: Types.ObjectId }>;
    for (const r of rows) {
      const fid = String(r.fileId);
      noChunkFiles.add(fid);
      fileByChunk.set(`__cv__${String(r.fileId)}`, fid);
    }
  }
  for (const s of allIds) {
    if (!fileByChunk.has(s)) orphanedNoChunk.add(s);
  }

  const countFiles = (set: Set<string>): number => {
    const s = new Set<string>();
    for (const cid of set) {
      const f = fileByChunk.get(cid);
      if (f) s.add(f);
    }
    return s.size;
  };

  const inSessionFiles = countFiles(inSessions);
  const projectFiles = countFiles(projectScoped);
  const orphanSessionFiles = countFiles(orphanedSessions);

  const breakdown: ScopeBreakdown = {
    inSessions: { files: inSessionFiles, vectors: inSessions.size },
    projectScoped: { files: projectFiles, vectors: projectScoped.size },
    orphanedSessions: {
      files: orphanSessionFiles,
      vectors: orphanedSessions.size,
    },
    orphanedNoChunk: {
      files: noChunkFiles.size,
      vectors: orphanedNoChunk.size,
    },
    total: {
      files:
        inSessionFiles + projectFiles + orphanSessionFiles + noChunkFiles.size,
      vectors:
        inSessions.size +
        projectScoped.size +
        orphanedSessions.size +
        orphanedNoChunk.size,
    },
  };

  let coverage: ScopeCoverage;
  if (breakdown.total.vectors === 0) coverage = "empty";
  else if (inSessions.size > 0) coverage = "session";
  else if (
    projectScoped.size > 0 &&
    orphanedSessions.size === 0 &&
    orphanedNoChunk.size === 0
  ) {
    coverage = "project-only";
  } else if (
    orphanedSessions.size + orphanedNoChunk.size > 0 &&
    projectScoped.size === 0
  ) {
    coverage = "orphan-only";
  } else {
    coverage = "mixed";
  }

  return { breakdown, coverage };
}

function scopeNotes(
  breakdown: ScopeBreakdown,
  coverage: ScopeCoverage,
  sidecarVectors: number,
): string[] {
  const notes: string[] = [];
  if (coverage === "empty") {
    notes.push(
      `no vectors for ${"embeddingModel"}=${"..."} and configured dim; nothing to sync`,
    );
  }
  if (coverage === "project-only") {
    notes.push(
      `${breakdown.projectScoped.vectors} project-scoped vectors are out of Phase 3 scope; readers use the Mongo vector store for projects`,
    );
    notes.push(
      "to populate the sidecar, ingest a file into a session so session-scoped ChunkVector rows are created",
    );
  }
  if (breakdown.inSessions.vectors > 0 && sidecarVectors === 0) {
    notes.push(
      `${breakdown.inSessions.vectors} session-scoped vectors exist but sidecar is empty; run --apply`,
    );
  }
  if (breakdown.orphanedSessions.vectors > 0) {
    notes.push(
      `${breakdown.orphanedSessions.vectors} orphaned session-scoped vectors (sessionId points to a deleted session); run --apply --reconcile to drop stale shards`,
    );
  }
  if (breakdown.orphanedNoChunk.vectors > 0) {
    notes.push(
      `${breakdown.orphanedNoChunk.vectors} orphaned vectors (chunkId has no Chunk row); manual purge recommended`,
    );
  }
  return notes;
}

main().catch(async (err) => {
  console.error(err);
  try {
    await mongoose.disconnect();
  } catch {
    // ignore
  }
  process.exit(1);
});
