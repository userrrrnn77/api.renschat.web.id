#!/usr/bin/env python3
"""
Phase 2 — TurboVec local index service (Unix domain socket, JSONL).

Long-lived Python process, single writer, private data dir. Internal API is
line-delimited JSON (JSONL): one request object per line, one response object
per line, correlated by `id`. Vectors are float32 little-endian base64 to
avoid JSON float precision loss; chunk text never crosses the socket.

Env (absolute paths required):
  TURBOVEC_SOCKET_PATH   path to Unix socket (absolute)
  TURBOVEC_DATA_DIR      private data dir (absolute, chmod 0700 on create)
  TURBOVEC_MAX_BATCH     max vectors per stage_batch (default 1024)
  TURBOVEC_MAX_PAYLOAD   max request line bytes (default 64 MiB)
  TURBOVEC_MAX_K         max k for search (default 100)
  TURBOVEC_MAX_DIM       max embedding dim (default 8192)
  TURBOVEC_MAX_STAGING   max vectors per staging shard (default 200000)
  TURBOVEC_CACHE_SHARDS  LRU shard cache size (default 64)
  TURBOVEC_QUEUE         max concurrent requests (default 8)

Commands:
  health                    -> {ok, version}
  list_files   sessionId, embeddingModel
                            -> {ok, files: [{fileId, count, dim}]}
  replace_shard sessionId, fileId, embeddingModel, dim,
                chunkIds[], idx[], vectorsB64[]
                            -> {ok, generation, count}
  stage_begin  sessionId, fileId, embeddingModel, dim
                            -> {ok, stageId}
  stage_batch  stageId, chunkIds[], idx[], vectorsB64[]
                            -> {ok, count}
  stage_commit stageId      -> {ok, generation, count}
  stage_abort  stageId      -> {ok}
  drop_shard   sessionId, fileId
                            -> {ok}
  search       sessionId, embeddingModel, dim, queryB64,
               fileIds[], k
                            -> {ok, results: [{chunkId, fileId, idx, sim}]}

Semantics:
  - Per-file candidate extraction then global merge. Order is
    (sim desc, fileId asc, idx asc, chunkId asc) — deterministic.
  - When `turbovec` is importable, each shard's 4-bit quantized index is
    used (APPROXIMATE scores). Otherwise exact cosine over stored
    L2-normalized float32 vectors is used (EXACT). The mapping
    position -> chunkId is exact in both paths.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import shutil
import signal
import sys
import time
import uuid
from collections import OrderedDict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

try:
    import numpy as np
except ImportError:  # pragma: no cover
    sys.stderr.write("numpy is required; see requirements.txt\n")
    raise

try:  # optional; 4-bit approximate index when available
    import turbovec  # type: ignore

    _HAS_TURBOVEC = True
except Exception:  # noqa: BLE001
    turbovec = None  # type: ignore
    _HAS_TURBOVEC = False

SERVICE_VERSION = "phase2-1.0.0"
MANIFEST_VERSION = 1
HEX_OBJECT_ID_LEN = 24


def _is_hex_object_id(v: Any) -> bool:
    if not isinstance(v, str) or len(v) != HEX_OBJECT_ID_LEN:
        return False
    try:
        int(v, 16)
    except ValueError:
        return False
    return True


def _log(fields: dict[str, Any], msg: str) -> None:
    sys.stderr.write(json.dumps({"ts": time.time(), **fields}) + " " + msg + "\n")
    sys.stderr.flush()


def _env_int(name: str, default: int, lo: int, hi: int) -> int:
    raw = os.environ.get(name)
    if raw is None:
        return default
    try:
        v = int(raw)
    except ValueError:
        raise SystemExit(f"{name} must be an integer")
    if v < lo or v > hi:
        raise SystemExit(f"{name} out of range [{lo}, {hi}]")
    return v


def _require_abs(name: str) -> Path:
    raw = os.environ.get(name)
    if not raw:
        raise SystemExit(f"{name} is required")
    p = Path(raw)
    if not p.is_absolute():
        raise SystemExit(f"{name} must be an absolute path")
    return p


def _atomic_write_json(path: Path, data: dict[str, Any]) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, separators=(",", ":"))
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def _decode_f32_b64(b64: str, dim: int) -> np.ndarray:
    if not isinstance(b64, str):
        raise ValueError("vector payload must be base64 string")
    raw = base64.b64decode(b64, validate=True)
    expected = dim * 4
    if len(raw) != expected:
        raise ValueError(f"vector byte length {len(raw)} != {expected}")
    vec = np.frombuffer(raw, dtype="<f4").astype(np.float32, copy=False)
    if not np.isfinite(vec).all():
        raise ValueError("vector contains non-finite values")
    return vec


def _normalize(vec: np.ndarray) -> np.ndarray:
    n = float(np.linalg.norm(vec))
    if not np.isfinite(n) or n <= 0.0:
        raise ValueError("zero or non-finite norm")
    return (vec / n).astype(np.float32, copy=False)


@dataclass
class Shard:
    file_id: str
    session_id: str
    embedding_model: str
    dim: int
    chunk_ids: list[str]
    idx: list[int]
    vectors: np.ndarray  # (n, dim) float32 L2-normalized
    tq_index: Any = None  # turbovec index when available


@dataclass
class Staging:
    stage_id: str
    session_id: str
    file_id: str
    embedding_model: str
    dim: int
    chunk_ids: list[str] = field(default_factory=list)
    idx: list[int] = field(default_factory=list)
    vectors: list[np.ndarray] = field(default_factory=list)
    created_at: float = field(default_factory=time.time)


class TurboVecService:
    def __init__(self) -> None:
        self.socket_path = _require_abs("TURBOVEC_SOCKET_PATH")
        self.data_dir = _require_abs("TURBOVEC_DATA_DIR")
        self.max_batch = _env_int("TURBOVEC_MAX_BATCH", 1024, 1, 1_000_000)
        self.max_payload = _env_int(
            "TURBOVEC_MAX_PAYLOAD", 64 * 1024 * 1024, 4096, 1 << 30
        )
        self.max_k = _env_int("TURBOVEC_MAX_K", 100, 1, 10_000)
        self.max_dim = _env_int("TURBOVEC_MAX_DIM", 8192, 1, 1 << 20)
        self.max_staging = _env_int(
            "TURBOVEC_MAX_STAGING", 200_000, 1, 10_000_000
        )
        self.cache_shards = _env_int("TURBOVEC_CACHE_SHARDS", 64, 1, 100_000)
        self.queue_limit = _env_int("TURBOVEC_QUEUE", 8, 1, 1024)

        self.data_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.data_dir, 0o700)
        except OSError:
            pass
        self.manifest_path = self.data_dir / "manifest.json"
        self.live_dir = self.data_dir / "live"
        self.staging_dir = self.data_dir / "staging"
        self.live_dir.mkdir(exist_ok=True)
        self.staging_dir.mkdir(exist_ok=True)
        # Staging is not durable: discard any half-written stage from a
        # previous run. Live shards are preserved (restore on restart).
        for child in self.staging_dir.iterdir():
            try:
                if child.is_dir():
                    shutil.rmtree(child, ignore_errors=True)
                else:
                    child.unlink()
            except OSError:
                pass

        self.manifest: dict[str, Any] = self._load_manifest()
        self._manifest_lock = asyncio.Lock()
        self._writer_lock = asyncio.Lock()
        self._queue = asyncio.Semaphore(self.queue_limit)
        self._cache: "OrderedDict[str, Shard]" = OrderedDict()
        self._stages: dict[str, Staging] = {}
        self._stop = asyncio.Event()

    # ── manifest ─────────────────────────────────────────────
    def _load_manifest(self) -> dict[str, Any]:
        if not self.manifest_path.exists():
            return {"version": MANIFEST_VERSION, "generation": 0, "files": {}}
        with open(self.manifest_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if data.get("version") != MANIFEST_VERSION:
            raise SystemExit("unsupported manifest version")
        return data

    def _next_generation(self) -> int:
        return int(self.manifest.get("generation", 0)) + 1

    async def _publish_manifest(self, new: dict[str, Any]) -> None:
        async with self._manifest_lock:
            await asyncio.to_thread(_atomic_write_json, self.manifest_path, new)
            self.manifest = new

    def _invalidate_cache(self, file_id: str) -> None:
        self._cache.pop(file_id, None)

    # ── shards ───────────────────────────────────────────────
    def _load_shard(self, file_id: str) -> Shard | None:
        cached = self._cache.get(file_id)
        if cached is not None:
            self._cache.move_to_end(file_id)
            return cached
        meta = self.manifest["files"].get(file_id)
        if not meta:
            return None
        path = self.data_dir / meta["rel_path"]
        if not path.exists():
            return None
        data = np.load(path, allow_pickle=False)
        vectors = data["vectors"].astype(np.float32, copy=False)
        chunk_ids = [str(x) for x in data["chunk_ids"].tolist()]
        idx = [int(x) for x in data["idx"].tolist()]
        shard = Shard(
            file_id=file_id,
            session_id=str(meta["session_id"]),
            embedding_model=str(meta["embedding_model"]),
            dim=int(meta["dim"]),
            chunk_ids=chunk_ids,
            idx=idx,
            vectors=vectors,
        )
        if _HAS_TURBOVEC:
            try:  # optional 4-bit approximate index
                index = turbovec.TurboQuantIndex(dim=shard.dim, bit_width=4)
                index.add(shard.vectors)
                shard.tq_index = index
            except Exception as e:  # noqa: BLE001
                _log({"warn": "turbovec_index_failed", "err": str(e)}, "fallback to exact cosine")
                shard.tq_index = None
        self._cache[file_id] = shard
        while len(self._cache) > self.cache_shards:
            self._cache.popitem(last=False)
        return shard

    def _write_shard(
        self,
        file_id: str,
        session_id: str,
        model: str,
        dim: int,
        chunk_ids: list[str],
        idx: list[int],
        vectors: np.ndarray,
        generation: int,
    ) -> str:
        gen_dir = self.live_dir / f"g{generation}"
        gen_dir.mkdir(parents=True, exist_ok=True)
        path = gen_dir / f"{file_id}.npz"
        np.savez(
            path,
            vectors=vectors,
            chunk_ids=np.array(chunk_ids, dtype="<U24"),
            idx=np.array(idx, dtype=np.int64),
        )
        rel = str(path.relative_to(self.data_dir))
        return rel

    # ── commands ─────────────────────────────────────────────
    async def handle(self, req: dict[str, Any]) -> dict[str, Any]:
        cmd = req.get("cmd")
        if cmd == "health":
            return {"ok": True, "version": SERVICE_VERSION, "turbovec": _HAS_TURBOVEC}
        if cmd == "list_files":
            return await self._list_files(req)
        if cmd == "replace_shard":
            return await self._replace_shard(req)
        if cmd == "stage_begin":
            return await self._stage_begin(req)
        if cmd == "stage_batch":
            return await self._stage_batch(req)
        if cmd == "stage_commit":
            return await self._stage_commit(req)
        if cmd == "stage_abort":
            return await self._stage_abort(req)
        if cmd == "drop_shard":
            return await self._drop_shard(req)
        if cmd == "search":
            return await self._search(req)
        return {"ok": False, "error": f"unknown cmd {cmd!r}"}

    def _validate_scope(self, req: dict[str, Any]) -> tuple[str, str, str, int]:
        session_id = req.get("sessionId")
        file_id = req.get("fileId")
        model = req.get("embeddingModel")
        dim = req.get("dim")
        if not _is_hex_object_id(session_id):
            raise ValueError("invalid sessionId")
        if not _is_hex_object_id(file_id):
            raise ValueError("invalid fileId")
        if not isinstance(model, str) or not model or len(model) > 128:
            raise ValueError("invalid embeddingModel")
        if not isinstance(dim, int) or dim < 1 or dim > self.max_dim:
            raise ValueError(f"dim out of range [1, {self.max_dim}]")
        return session_id, file_id, model, dim

    def _decode_batch(
        self, req: dict[str, Any], dim: int
    ) -> tuple[list[str], list[int], np.ndarray]:
        chunk_ids = req.get("chunkIds")
        idx = req.get("idx")
        vectors_b64 = req.get("vectorsB64")
        if not isinstance(chunk_ids, list) or not isinstance(idx, list):
            raise ValueError("chunkIds and idx must be arrays")
        if not isinstance(vectors_b64, list):
            raise ValueError("vectorsB64 must be an array")
        n = len(chunk_ids)
        if n == 0:
            raise ValueError("empty batch")
        if n > self.max_batch:
            raise ValueError(f"batch {n} exceeds max_batch {self.max_batch}")
        if len(idx) != n or len(vectors_b64) != n:
            raise ValueError("chunkIds/idx/vectorsB64 length mismatch")
        decoded: list[np.ndarray] = []
        for i in range(n):
            if not _is_hex_object_id(chunk_ids[i]):
                raise ValueError(f"invalid chunkId at position {i}")
            j = idx[i]
            if not isinstance(j, int) or j < 0 or j > 2**31 - 1:
                raise ValueError(f"invalid idx at position {i}")
            decoded.append(_normalize(_decode_f32_b64(vectors_b64[i], dim)))
        return list(chunk_ids), list(idx), np.stack(decoded)

    async def _list_files(self, req: dict[str, Any]) -> dict[str, Any]:
        session_id = req.get("sessionId")
        model = req.get("embeddingModel")
        if not _is_hex_object_id(session_id):
            raise ValueError("invalid sessionId")
        if not isinstance(model, str) or not model:
            raise ValueError("invalid embeddingModel")
        files = []
        for fid, meta in self.manifest["files"].items():
            if meta.get("session_id") == session_id and meta.get("embedding_model") == model:
                files.append(
                    {"fileId": fid, "count": int(meta["count"]), "dim": int(meta["dim"])}
                )
        return {"ok": True, "files": files}

    async def _replace_shard(self, req: dict[str, Any]) -> dict[str, Any]:
        session_id, file_id, model, dim = self._validate_scope(req)
        chunk_ids, idx, vectors = self._decode_batch(req, dim)
        async with self._writer_lock:
            await self._commit_shard(
                file_id=file_id,
                session_id=session_id,
                model=model,
                dim=dim,
                chunk_ids=chunk_ids,
                idx=idx,
                vectors=vectors,
            )
        return {"ok": True, "generation": self.manifest["generation"], "count": len(chunk_ids)}

    async def _stage_begin(self, req: dict[str, Any]) -> dict[str, Any]:
        session_id, file_id, model, dim = self._validate_scope(req)
        stage_id = uuid.uuid4().hex
        self._stages[stage_id] = Staging(
            stage_id=stage_id,
            session_id=session_id,
            file_id=file_id,
            embedding_model=model,
            dim=dim,
        )
        # Create staging directory for crash diagnostics; contents removed
        # on startup if not committed.
        (self.staging_dir / stage_id).mkdir(parents=True, exist_ok=True)
        return {"ok": True, "stageId": stage_id}

    async def _stage_batch(self, req: dict[str, Any]) -> dict[str, Any]:
        stage_id = req.get("stageId")
        if not isinstance(stage_id, str) or stage_id not in self._stages:
            raise ValueError("unknown stageId")
        stage = self._stages[stage_id]
        chunk_ids, idx, vectors = self._decode_batch(req, stage.dim)
        if len(stage.chunk_ids) + len(chunk_ids) > self.max_staging:
            raise ValueError(
                f"staging {len(stage.chunk_ids) + len(chunk_ids)} exceeds max {self.max_staging}"
            )
        stage.chunk_ids.extend(chunk_ids)
        stage.idx.extend(idx)
        stage.vectors.append(vectors)
        return {"ok": True, "count": len(stage.chunk_ids)}

    async def _stage_commit(self, req: dict[str, Any]) -> dict[str, Any]:
        stage_id = req.get("stageId")
        if not isinstance(stage_id, str) or stage_id not in self._stages:
            raise ValueError("unknown stageId")
        stage = self._stages[stage_id]
        if not stage.vectors:
            self._stages.pop(stage_id, None)
            shutil.rmtree(self.staging_dir / stage_id, ignore_errors=True)
            raise ValueError("staging is empty")
        chunk_ids = list(stage.chunk_ids)
        idx = list(stage.idx)
        if len(set(chunk_ids)) != len(chunk_ids):
            raise ValueError("duplicate chunkId in staging")
        if len(set(idx)) != len(idx):
            raise ValueError("duplicate idx in staging")
        vectors = np.concatenate(stage.vectors, axis=0)
        async with self._writer_lock:
            await self._commit_shard(
                file_id=stage.file_id,
                session_id=stage.session_id,
                model=stage.embedding_model,
                dim=stage.dim,
                chunk_ids=chunk_ids,
                idx=idx,
                vectors=vectors,
            )
            self._stages.pop(stage_id, None)
            shutil.rmtree(self.staging_dir / stage_id, ignore_errors=True)
        return {
            "ok": True,
            "generation": self.manifest["generation"],
            "count": len(chunk_ids),
        }

    async def _stage_abort(self, req: dict[str, Any]) -> dict[str, Any]:
        stage_id = req.get("stageId")
        if not isinstance(stage_id, str):
            raise ValueError("invalid stageId")
        self._stages.pop(stage_id, None)
        shutil.rmtree(self.staging_dir / stage_id, ignore_errors=True)
        return {"ok": True}

    async def _drop_shard(self, req: dict[str, Any]) -> dict[str, Any]:
        session_id = req.get("sessionId")
        file_id = req.get("fileId")
        if not _is_hex_object_id(session_id) or not _is_hex_object_id(file_id):
            raise ValueError("invalid scope")
        async with self._writer_lock:
            current = self.manifest["files"].get(file_id)
            if not current or current.get("session_id") != session_id:
                return {"ok": True}
            next_gen = self._next_generation()
            files = dict(self.manifest["files"])
            files.pop(file_id, None)
            new_manifest = {
                "version": MANIFEST_VERSION,
                "generation": next_gen,
                "files": files,
            }
            await self._publish_manifest(new_manifest)
            self._invalidate_cache(file_id)
        return {"ok": True}

    async def _commit_shard(
        self,
        *,
        file_id: str,
        session_id: str,
        model: str,
        dim: int,
        chunk_ids: list[str],
        idx: list[int],
        vectors: np.ndarray,
    ) -> None:
        if vectors.shape != (len(chunk_ids), dim):
            raise ValueError("vector shape mismatch")
        next_gen = self._next_generation()
        rel = self._write_shard(
            file_id=file_id,
            session_id=session_id,
            model=model,
            dim=dim,
            chunk_ids=chunk_ids,
            idx=idx,
            vectors=vectors,
            generation=next_gen,
        )
        files = dict(self.manifest["files"])
        files[file_id] = {
            "session_id": session_id,
            "embedding_model": model,
            "dim": dim,
            "count": len(chunk_ids),
            "rel_path": rel,
        }
        new_manifest = {
            "version": MANIFEST_VERSION,
            "generation": next_gen,
            "files": files,
        }
        await self._publish_manifest(new_manifest)
        self._invalidate_cache(file_id)

    async def _search(self, req: dict[str, Any]) -> dict[str, Any]:
        session_id = req.get("sessionId")
        model = req.get("embeddingModel")
        dim = req.get("dim")
        file_ids = req.get("fileIds")
        k = req.get("k")
        query_b64 = req.get("queryB64")
        if not _is_hex_object_id(session_id):
            raise ValueError("invalid sessionId")
        if not isinstance(model, str) or not model:
            raise ValueError("invalid embeddingModel")
        if not isinstance(dim, int) or dim < 1 or dim > self.max_dim:
            raise ValueError("invalid dim")
        if not isinstance(file_ids, list) or not file_ids:
            return {"ok": True, "results": []}
        if not all(_is_hex_object_id(f) for f in file_ids):
            raise ValueError("invalid fileIds")
        if not isinstance(k, int) or k < 1:
            raise ValueError("invalid k")
        k = min(k, self.max_k)
        query = _normalize(_decode_f32_b64(query_b64, dim))

        # Snapshot manifest for this search. Readers see a fully
        # consistent generation even if a writer replaces a shard
        # mid-flight.
        async with self._manifest_lock:
            manifest_files = dict(self.manifest["files"])

        candidates: list[tuple[float, str, int, str]] = []
        for fid in file_ids:
            meta = manifest_files.get(fid)
            if not meta:
                continue
            if meta.get("session_id") != session_id:
                continue
            if meta.get("embedding_model") != model:
                continue
            if int(meta.get("dim", 0)) != dim:
                continue
            shard = self._load_shard(fid)
            if shard is None:
                continue
            per_file_k = min(k, len(shard.chunk_ids))
            if per_file_k == 0:
                continue
            # Per-file candidate extraction (exact cosine; approximate
            # when a 4-bit quantized index is available).
            if shard.tq_index is not None:
                try:  # pragma: no cover — turbovec optional
                    # TurboVec 1.1.2 returns scores and insertion positions per query.
                    sims, positions = shard.tq_index.search(query[None, :], per_file_k)
                    hits = []
                    for sim, pos in zip(sims[0], positions[0], strict=True):
                        if not 0 <= pos < len(shard.chunk_ids):
                            raise ValueError("invalid TurboVec position")
                        hits.append(
                            (float(sim), fid, int(shard.idx[pos]), shard.chunk_ids[pos])
                        )
                    candidates.extend(hits)
                    continue
                except Exception as e:  # noqa: BLE001
                    _log(
                        {"warn": "turbovec_query_failed", "err": str(e)},
                        "fallback to exact cosine",
                    )
            scores = shard.vectors @ query
            order = np.argsort(-scores, kind="stable")[:per_file_k]
            for pos in order.tolist():
                candidates.append(
                    (
                        float(scores[pos]),
                        fid,
                        int(shard.idx[pos]),
                        shard.chunk_ids[pos],
                    )
                )

        candidates.sort(key=lambda t: (-t[0], t[1], t[2], t[3]))
        top = candidates[:k]
        return {
            "ok": True,
            "results": [
                {"chunkId": c[3], "fileId": c[1], "idx": c[2], "sim": c[0]}
                for c in top
            ],
        }

    # ── lifecycle ────────────────────────────────────────────
    async def run(self) -> None:
        if self.socket_path.exists():
            try:
                self.socket_path.unlink()
            except OSError:
                pass
        server = await asyncio.start_unix_server(
            self._client,
            path=str(self.socket_path),
            limit=self.max_payload + 4096,
        )
        try:
            os.chmod(self.socket_path, 0o600)
        except OSError:
            pass
        _log(
            {"socket": str(self.socket_path), "data": str(self.data_dir), "turbovec": _HAS_TURBOVEC},
            "turbovec service ready",
        )

        def _shutdown(*_: Any) -> None:
            self._stop.set()

        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, _shutdown)
            except NotImplementedError:  # pragma: no cover
                pass

        async with server:
            await self._stop.wait()
        server.close()
        await server.wait_closed()
        try:
            self.socket_path.unlink()
        except OSError:
            pass
        _log({}, "turbovec service stopped")

    async def _client(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        try:
            while True:
                try:
                    line = await reader.readline()
                except asyncio.LimitOverrunError:
                    await self._reply(writer, None, {"ok": False, "error": "payload too large"})
                    return
                if not line:
                    return
                if len(line) > self.max_payload:
                    await self._reply(writer, None, {"ok": False, "error": "payload too large"})
                    return
                try:
                    req = json.loads(line.decode("utf-8"))
                except json.JSONDecodeError:
                    await self._reply(writer, None, {"ok": False, "error": "invalid json"})
                    continue
                req_id = req.get("id") if isinstance(req, dict) else None
                try:
                    async with self._queue:
                        resp = await self.handle(req)
                except Exception as e:  # noqa: BLE001
                    resp = {"ok": False, "error": f"{type(e).__name__}: {e}"}
                if req_id is not None:
                    resp = {"id": req_id, **resp}
                await self._reply(writer, req_id, resp)
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:  # noqa: BLE001
                pass

    async def _reply(
        self,
        writer: asyncio.StreamWriter,
        req_id: Any,
        resp: dict[str, Any],
    ) -> None:
        if req_id is not None and "id" not in resp:
            resp = {"id": req_id, **resp}
        writer.write((json.dumps(resp, separators=(",", ":")) + "\n").encode("utf-8"))
        try:
            await writer.drain()
        except Exception:  # noqa: BLE001
            pass


def main() -> None:
    try:
        asyncio.run(TurboVecService().run())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()