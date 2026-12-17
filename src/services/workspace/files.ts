// backend/src/services/workspace/files.ts
//
// Phase 2 — file API workspace.
//
// Kontrak:
//   - Satu workdir privat per workspace, di-resolve dari `workspace.workdir`
//     relatif WORKSPACE_ROOT.
//   - Path relatif terhadap workdir. Reject: absolut, `..`, symlink di
//     komponen mana pun, special files (device/fifo/socket).
//   - Revisi = sha256(konten) → 16 hex. Write/patch menerima
//     `expectedRevision` (null = file harus belum ada) dan gagal dengan
//     `WorkspaceFileConflictError` bila tidak cocok (CAS).
//   - Mutasi di-serialisasi terhadap run lewat `withWorkspaceLock()`,
//     sehingga diff akurat (tidak ada tulisan bersamaan).
//   - Batas: WORKSPACE_FILE_MAX_BYTES, WORKSPACE_FILE_MAX_COUNT,
//     WORKSPACE_FILE_TOTAL_BYTES, WORKSPACE_DIFF_MAX_BYTES.
import { promises as fsp, constants as fsConst } from "node:fs";
import type { Stats } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { Types } from "mongoose";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { WorkspaceModel } from "../../models/Workspace.js";
import { releaseWorkspaceLock, waitWorkspaceLock } from "./dbLock.js";
import { touchWorkspaceActivity } from "./lifecycle.js";

// ── Error kontrak ─────────────────────────────────────────────────────────
export class WorkspaceFileError extends Error {
  readonly code: string = "WORKSPACE_FILE_ERROR";
  constructor(msg: string) {
    super(msg);
    this.name = "WorkspaceFileError";
  }
}
export class WorkspaceFilePathError extends WorkspaceFileError {
  override readonly code = "WORKSPACE_FILE_PATH";
}
export class WorkspaceFileNotFoundError extends WorkspaceFileError {
  override readonly code = "WORKSPACE_FILE_NOT_FOUND";
}
export class WorkspaceFileConflictError extends WorkspaceFileError {
  override readonly code = "WORKSPACE_FILE_CONFLICT";
}
export class WorkspaceFileLimitError extends WorkspaceFileError {
  override readonly code = "WORKSPACE_FILE_LIMIT";
}
export class WorkspaceFileBusyError extends WorkspaceFileError {
  override readonly code = "WORKSPACE_FILE_BUSY";
}

// ── Mutex per workspace ───────────────────────────────────────────────────
const locks = new Map<string, Promise<unknown>>();
export function withWorkspaceLock<T>(
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const safe = run.then(
    () => undefined,
    () => undefined,
  );
  locks.set(key, safe);
  safe.then(() => {
    if (locks.get(key) === safe) locks.delete(key);
  });
  return run;
}

// ── Path safety ───────────────────────────────────────────────────────────
function sanitizeRelPath(rel: string): string {
  if (typeof rel !== "string" || rel.length === 0) {
    throw new WorkspaceFilePathError("empty path");
  }
  if (rel.includes("\0")) {
    throw new WorkspaceFilePathError("path contains null byte");
  }
  if (path.isAbsolute(rel) || /^[a-zA-Z]:[\\/]/.test(rel)) {
    throw new WorkspaceFilePathError(`absolute path rejected: ${rel}`);
  }
  const normalized = path.posix.normalize(rel);
  if (normalized === "." || normalized === "..") {
    throw new WorkspaceFilePathError(`trivial path rejected: ${rel}`);
  }
  if (normalized.startsWith("../") || normalized === "..") {
    throw new WorkspaceFilePathError(`path escapes root: ${rel}`);
  }
  return normalized;
}

// Workdir harus direktori asli. ENOENT/EACCES sengaja diteruskan supaya
// tidak terbaca sebagai workspace kosong.
async function assertRootDirectory(root: string): Promise<void> {
  const st = await fsp.lstat(root);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new WorkspaceFilePathError("workspace directory is invalid");
  }
}

async function walkParents(
  root: string,
  parts: string[],
  opts: { create: boolean },
): Promise<string> {
  await assertRootDirectory(root);
  let cur = root;
  for (const [index, part] of parts.entries()) {
    cur = path.join(cur, part);
    // Pesan error hanya boleh memuat path relatif.
    const label = parts.slice(0, index + 1).join("/");
    let st: Stats;
    try {
      st = await fsp.lstat(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        if (opts.create) {
          await fsp.mkdir(cur, { mode: 0o755 });
          continue;
        }
        throw new WorkspaceFileNotFoundError(`parent missing: ${label}`);
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new WorkspaceFilePathError(`symlink in path: ${label}`);
    }
    if (!st.isDirectory()) {
      throw new WorkspaceFilePathError(`not a directory: ${label}`);
    }
  }
  return cur;
}

interface Resolved {
  abs: string;
  rel: string;
}

async function resolveRead(root: string, rel: string): Promise<Resolved> {
  const normalized = sanitizeRelPath(rel);
  const parts = normalized.split("/");
  const filename = parts.pop()!;
  const parent = await walkParents(root, parts, { create: false });
  const abs = path.join(parent, filename);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new WorkspaceFilePathError("resolved path escapes root");
  }
  let st: Stats;
  try {
    st = await fsp.lstat(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new WorkspaceFileNotFoundError(normalized);
    }
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new WorkspaceFilePathError(`symlink rejected: ${normalized}`);
  }
  if (!st.isFile()) {
    throw new WorkspaceFilePathError(`not a regular file: ${normalized}`);
  }
  return { abs, rel: normalized };
}

async function resolveWrite(root: string, rel: string): Promise<Resolved> {
  const normalized = sanitizeRelPath(rel);
  const parts = normalized.split("/");
  const filename = parts.pop()!;
  const parent = await walkParents(root, parts, { create: true });
  const abs = path.join(parent, filename);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new WorkspaceFilePathError("resolved path escapes root");
  }
  try {
    const st = await fsp.lstat(abs);
    if (st.isSymbolicLink()) {
      throw new WorkspaceFilePathError(`symlink rejected: ${normalized}`);
    }
    if (!st.isFile()) {
      throw new WorkspaceFilePathError(`not a regular file: ${normalized}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return { abs, rel: normalized };
}

// ── Revisi ────────────────────────────────────────────────────────────────
function hash(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex").slice(0, 16);
}

// ── Pengukuran ────────────────────────────────────────────────────────────
export async function measureWorkspace(
  workdir: string,
): Promise<{ bytes: number; files: number }> {
  let bytes = 0;
  let files = 0;
  async function walk(dir: string): Promise<void> {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(p);
        continue;
      }
      if (!e.isFile()) continue;

      let st: Stats;
      try {
        st = await fsp.lstat(p);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }
      if (st.isSymbolicLink()) continue;
      bytes += st.size;
      files += 1;
    }
  }
  await walk(workdir);
  return { bytes, files };
}

// ── Workdir resolution (dari DB) ──────────────────────────────────────────
function resolveRoot(): string {
  return path.resolve(env.WORKSPACE_ROOT);
}

export async function getWorkdirFor(
  userId: Types.ObjectId,
  sessionId: Types.ObjectId,
): Promise<{ workspaceId: Types.ObjectId; abs: string }> {
  const doc = await WorkspaceModel.findOne({
    userId,
    sessionId,
    status: { $in: ["active", "closing"] },
  })
    .select({ _id: 1, workdir: 1 })
    .lean();
  if (!doc) throw new WorkspaceFileError("no active workspace");
  const root = resolveRoot();
  const abs = path.resolve(root, doc.workdir);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new WorkspaceFilePathError("workdir escapes WORKSPACE_ROOT");
  }
  return { workspaceId: doc._id, abs };
}

// ── Tipe publik ───────────────────────────────────────────────────────────
export interface FileEntry {
  path: string;
  size: number;
  revision: string;
  mtime: string;
}
export interface ReadResult {
  content: string;
  revision: string;
  size: number;
  mtime: string;
}
export interface WriteResult {
  revision: string;
  size: number;
}
export interface PatchOp {
  find: string;
  replace: string;
}
export interface DiffResult {
  patch: string;
  added: number;
  removed: number;
  truncated: boolean;
}
export interface SnapshotEntry {
  path: string;
  revision: string;
  size: number;
}
export interface Snapshot {
  takenAt: Date;
  files: Map<string, SnapshotEntry>;
}
export interface SnapshotDiff {
  added: SnapshotEntry[];
  removed: SnapshotEntry[];
  modified: Array<{ before: SnapshotEntry; after: SnapshotEntry }>;
  truncated: boolean;
}

// ── Inti (workdir-only, bisa dites tanpa DB) ──────────────────────────────
export async function listFilesIn(workdir: string): Promise<FileEntry[]> {
  const out: FileEntry[] = [];
  const maxCount = env.WORKSPACE_FILE_MAX_COUNT;
  await assertRootDirectory(workdir);
  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (out.length >= maxCount) return;
      const abs = path.join(dir, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        await walk(abs, rel);
        continue;
      }
      if (!e.isFile()) continue;

      let st: Stats;
      try {
        st = await fsp.lstat(abs);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }
      if (st.isSymbolicLink()) continue;

      let buf: Buffer;
      try {
        buf = await fsp.readFile(abs);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }

      out.push({
        path: rel,
        size: st.size,
        revision: hash(buf),
        mtime: st.mtime.toISOString(),
      });
    }
  }
  await walk(workdir, "");
  return out;
}

export async function readFileIn(
  workdir: string,
  rel: string,
): Promise<ReadResult> {
  const { abs, rel: normalized } = await resolveRead(workdir, rel);
  const buf = await fsp.readFile(abs);
  if (buf.length > env.WORKSPACE_FILE_MAX_BYTES) {
    throw new WorkspaceFileLimitError(
      `file too large: ${normalized} (${buf.length} > ${env.WORKSPACE_FILE_MAX_BYTES})`,
    );
  }
  if (buf.includes(0)) {
    throw new WorkspaceFileError(
      `binary file not readable as text: ${normalized}`,
    );
  }
  const st = await fsp.lstat(abs);
  return {
    content: buf.toString("utf-8"),
    revision: hash(buf),
    size: buf.length,
    mtime: st.mtime.toISOString(),
  };
}

export async function writeFileIn(
  workdir: string,
  rel: string,
  content: string,
  expectedRevision: string | null,
): Promise<WriteResult> {
  const buf = Buffer.from(content, "utf-8");
  if (buf.length > env.WORKSPACE_FILE_MAX_BYTES) {
    throw new WorkspaceFileLimitError(
      `content too large: ${buf.length} > ${env.WORKSPACE_FILE_MAX_BYTES}`,
    );
  }
  const { abs, rel: normalized } = await resolveWrite(workdir, rel);

  let current: Buffer | null = null;
  try {
    current = await fsp.readFile(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (current === null) {
    if (expectedRevision !== null) {
      throw new WorkspaceFileConflictError(
        `expected revision ${expectedRevision} but file does not exist (${normalized})`,
      );
    }
  } else {
    const currentRevision = hash(current);
    if (expectedRevision === null) {
      throw new WorkspaceFileConflictError(
        `file already exists (${normalized}) with revision ${currentRevision}`,
      );
    }
    if (currentRevision !== expectedRevision) {
      throw new WorkspaceFileConflictError(
        `revision mismatch for ${normalized}: expected ${expectedRevision} got ${currentRevision}`,
      );
    }
  }
  const total = await measureWorkspace(workdir);
  const projected = total.bytes - (current?.length ?? 0) + buf.length;
  if (projected > env.WORKSPACE_FILE_TOTAL_BYTES) {
    throw new WorkspaceFileLimitError(
      `workspace total would exceed limit: ${projected} > ${env.WORKSPACE_FILE_TOTAL_BYTES}`,
    );
  }
  const fd = await fsp.open(
    abs,
    fsConst.O_WRONLY | fsConst.O_CREAT | fsConst.O_TRUNC | fsConst.O_NOFOLLOW,
    0o644,
  );
  try {
    await fd.writeFile(buf);
  } finally {
    await fd.close();
  }
  return { revision: hash(buf), size: buf.length };
}

export async function patchFileIn(
  workdir: string,
  rel: string,
  ops: PatchOp[],
  expectedRevision: string,
): Promise<WriteResult> {
  const current = await readFileIn(workdir, rel);
  if (current.revision !== expectedRevision) {
    throw new WorkspaceFileConflictError(
      `revision mismatch for ${rel}: expected ${expectedRevision} got ${current.revision}`,
    );
  }
  let text = current.content;
  for (const op of ops) {
    if (!op.find) {
      throw new WorkspaceFileError("patch: find string empty");
    }
    const idx = text.indexOf(op.find);
    if (idx === -1) {
      throw new WorkspaceFileConflictError(
        `patch: find string not present in ${rel}: ${op.find.slice(0, 80)}`,
      );
    }
    if (text.indexOf(op.find, idx + 1) !== -1) {
      throw new WorkspaceFileConflictError(
        `patch: find string not unique in ${rel}: ${op.find.slice(0, 80)}`,
      );
    }
    text = text.slice(0, idx) + op.replace + text.slice(idx + op.find.length);
  }
  return writeFileIn(workdir, rel, text, expectedRevision);
}

function simpleLineDiff(a: string, b: string, maxBytes: number): DiffResult {
  const aLines = a.split("\n");
  const bLines = b.split("\n");
  let start = 0;
  while (
    start < aLines.length &&
    start < bLines.length &&
    aLines[start] === bLines[start]
  ) {
    start += 1;
  }
  let endA = aLines.length - 1;
  let endB = bLines.length - 1;
  while (endA >= start && endB >= start && aLines[endA] === bLines[endB]) {
    endA -= 1;
    endB -= 1;
  }
  const removed = endA - start + 1;
  const added = endB - start + 1;
  if (removed === 0 && added === 0) {
    return { patch: "", added: 0, removed: 0, truncated: false };
  }
  let patch = `@@ -${start + 1},${removed} +${start + 1},${added} @@\n`;
  for (let i = start; i <= endA; i += 1) patch += `-${aLines[i]}\n`;
  for (let i = start; i <= endB; i += 1) patch += `+${bLines[i]}\n`;
  let truncated = false;
  if (Buffer.byteLength(patch) > maxBytes) {
    patch = Buffer.from(patch).subarray(0, maxBytes).toString("utf-8");
    patch += "\n... [diff truncated]\n";
    truncated = true;
  }
  return { patch, added, removed, truncated };
}

export async function diffFilesIn(
  workdir: string,
  a: string,
  b: string,
): Promise<DiffResult> {
  const [ra, rb] = await Promise.all([
    readFileIn(workdir, a),
    readFileIn(workdir, b),
  ]);
  return simpleLineDiff(ra.content, rb.content, env.WORKSPACE_DIFF_MAX_BYTES);
}

export async function diffProposedIn(
  workdir: string,
  rel: string,
  proposed: string,
): Promise<DiffResult> {
  const current = await readFileIn(workdir, rel);
  return simpleLineDiff(
    current.content,
    proposed,
    env.WORKSPACE_DIFF_MAX_BYTES,
  );
}

// ── Snapshot ──────────────────────────────────────────────────────────────
const snapshots = new Map<string, Snapshot>();

export async function createSnapshotIn(
  workdir: string,
  key: string,
): Promise<Snapshot> {
  const entries = await listFilesIn(workdir);
  const files = new Map<string, SnapshotEntry>();
  for (const e of entries) {
    files.set(e.path, { path: e.path, revision: e.revision, size: e.size });
  }
  const snap: Snapshot = { takenAt: new Date(), files };
  snapshots.set(key, snap);
  return snap;
}

export async function diffAgainstSnapshotIn(
  workdir: string,
  key: string,
): Promise<SnapshotDiff> {
  const snap = snapshots.get(key);
  if (!snap) throw new WorkspaceFileError("no snapshot taken");
  const current = await listFilesIn(workdir);
  const currentByPath = new Map<string, SnapshotEntry>();
  for (const e of current) {
    currentByPath.set(e.path, {
      path: e.path,
      revision: e.revision,
      size: e.size,
    });
  }
  const added: SnapshotEntry[] = [];
  const removed: SnapshotEntry[] = [];
  const modified: Array<{ before: SnapshotEntry; after: SnapshotEntry }> = [];
  for (const [p, now] of currentByPath) {
    const before = snap.files.get(p);
    if (!before) added.push(now);
    else if (before.revision !== now.revision)
      modified.push({ before, after: now });
  }
  for (const [p, before] of snap.files) {
    if (!currentByPath.has(p)) removed.push(before);
  }
  const budget = env.WORKSPACE_DIFF_MAX_BYTES;
  let acc = 0;
  const cut = <T>(arr: T[]): T[] => {
    const out: T[] = [];
    for (const item of arr) {
      const size = JSON.stringify(item).length;
      if (acc + size > budget) break;
      out.push(item);
      acc += size;
    }
    return out;
  };
  const totalSize = JSON.stringify({ added, removed, modified }).length;
  const truncated = totalSize > budget;
  return {
    added: truncated ? cut(added) : added,
    removed: truncated ? cut(removed) : removed,
    modified: truncated ? cut(modified) : modified,
    truncated,
  };
}

// ── Wrapper DB-aware ──────────────────────────────────────────────────────
export async function listFiles(
  userId: Types.ObjectId,
  sessionId: Types.ObjectId,
): Promise<FileEntry[]> {
  const { abs } = await getWorkdirFor(userId, sessionId);
  return listFilesIn(abs);
}

export async function readFile(
  userId: Types.ObjectId,
  sessionId: Types.ObjectId,
  rel: string,
): Promise<ReadResult> {
  const { abs } = await getWorkdirFor(userId, sessionId);
  return readFileIn(abs, rel);
}

export async function writeFile(
  userId: Types.ObjectId,
  sessionId: Types.ObjectId,
  rel: string,
  content: string,
  expectedRevision: string | null,
): Promise<WriteResult> {
  const { abs, workspaceId } = await getWorkdirFor(userId, sessionId);
  return withMutationLock(sessionId, workspaceId, abs, () =>
    writeFileIn(abs, rel, content, expectedRevision),
  );
}

export async function patchFile(
  userId: Types.ObjectId,
  sessionId: Types.ObjectId,
  rel: string,
  ops: PatchOp[],
  expectedRevision: string,
): Promise<WriteResult> {
  const { abs, workspaceId } = await getWorkdirFor(userId, sessionId);
  return withMutationLock(sessionId, workspaceId, abs, () =>
    patchFileIn(abs, rel, ops, expectedRevision),
  );
}

export async function diffFiles(
  userId: Types.ObjectId,
  sessionId: Types.ObjectId,
  a: string,
  b: string,
): Promise<DiffResult> {
  const { abs } = await getWorkdirFor(userId, sessionId);
  return diffFilesIn(abs, a, b);
}

export async function diffProposed(
  userId: Types.ObjectId,
  sessionId: Types.ObjectId,
  rel: string,
  proposed: string,
): Promise<DiffResult> {
  const { abs } = await getWorkdirFor(userId, sessionId);
  return diffProposedIn(abs, rel, proposed);
}

export async function createSnapshot(
  userId: Types.ObjectId,
  sessionId: Types.ObjectId,
): Promise<Snapshot> {
  const { abs, workspaceId } = await getWorkdirFor(userId, sessionId);
  return createSnapshotIn(abs, String(workspaceId));
}

export async function diffAgainstSnapshot(
  userId: Types.ObjectId,
  sessionId: Types.ObjectId,
): Promise<SnapshotDiff> {
  const { abs, workspaceId } = await getWorkdirFor(userId, sessionId);
  return diffAgainstSnapshotIn(abs, String(workspaceId));
}

// Mutasi diserialisasi terhadap run dan close, lintas proses.
async function withMutationLock<T>(
  sessionId: Types.ObjectId,
  workspaceId: Types.ObjectId,
  abs: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withWorkspaceLock(String(workspaceId), async () => {
    const holder = new Types.ObjectId();
    const owner = `mutation-${process.pid}`;
    if (
      !(await waitWorkspaceLock(workspaceId, holder, owner, 30_000, 15_000))
    ) {
      throw new WorkspaceFileBusyError(
        "workspace sedang dipakai job lain; coba lagi setelah selesai",
      );
    }
    try {
      const active = await WorkspaceModel.findOne({
        _id: workspaceId,
        sessionId,
        status: "active",
      })
        .select({ _id: 1 })
        .lean();
      if (!active) throw new WorkspaceFileError("no active workspace");
      const result = await fn();
      await syncScratch(workspaceId, abs);
      await touchWorkspaceActivity(sessionId).catch((err) => {
        logger.warn({ err }, "workspace activity touch failed");
      });
      return result;
    } finally {
      await releaseWorkspaceLock(workspaceId, holder, owner).catch((err) => {
        logger.warn({ err }, "workspace mutation lock release failed");
      });
    }
  });
}

async function syncScratch(
  workspaceId: Types.ObjectId,
  abs: string,
): Promise<void> {
  try {
    const { bytes, files } = await measureWorkspace(abs);
    await WorkspaceModel.updateOne(
      { _id: workspaceId },
      { $set: { "scratch.bytes": bytes, "scratch.files": files } },
    );
  } catch (err) {
    logger.warn({ err }, "workspace scratch sync failed");
  }
}
