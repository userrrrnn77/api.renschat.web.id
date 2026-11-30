# Phase 5 — Keputusan vector store

Status: **baseline dipertahankan, tanpa migrasi wajib**. Dokumen ini
merekam pengamatan kode aktual (`env.ts`, `Chunk.ts`, `types.ts`),
benchmark sintetis yang bisa dijalankan offline, dan rencana migrasi
bila gap skala terbukti di produksi.

## 1. Keadaan saat ini (dari file yang tersedia)

- **`Chunk.ts`**: index `fileId+idx`, text index `chunk_text`,
  `embeddedAt` sparse. **Tidak ada index `sessionId`.** Identifier
  search `find({sessionId, text: /regex/})` akan full collection scan
  tanpa index baru. **Diperbaiki di paket ini.**
- **`env.ts`**: `EMBEDDING_DIM=4096` (bukan 1024), `RAG_MIN_SIM=0.3`,
  `RAG_TOP_K=6`. Scan limit **tidak** ada knob; di-hardcode 2000 di
  `vectorStore.ts`. **Ditambah `RAG_VECTOR_SCAN_LIMIT`.**
- **`types.ts`**: `RetrieveOptions` tidak punya `history`. **Ditambah.**
- **Biaya RAM**: `2000 × 4096 × 8 = ~65 MB` per source, `~130 MB` untuk
  dua source (baru + legacy). Naik dari estimasi awal (1024 dim).
- **Latency cosine**: `2000 × 2 × 4096 ≈ 16M` perkalian float64;
  estimasi 100–300 ms CPU. **Belum diukur pada sesi ini.**
- **`documentReview.ts`**: bounded (top 4, timeout 4 s, concurrency 2,
  dedup owner). Tidak diubah.
- **`reranker.ts` (baru)**: bounded (timeout 2 s, default off).
- **`queryRewrite.ts` (baru)**: satu DB lookup `FileDocModel` saat
  ordinal terdeteksi dan riwayat memuat ≥2 lampiran.

## 2. Benchmark yang sudah bisa dijalankan offline

`tests/eval/phase5/phase5.offline.test.ts` mengunci:

| Fixture | Stage A (hybrid) | Stage B (+identifier) | Catatan |
|---|---|---|---|
| `old-chunk-outside-window` | belum dijalankan | belum dijalankan | Ditutup oleh identifier channel |
| `same-name-files` | belum dijalankan | belum dijalankan | Ditutup oleh identifier + weight 1.5 |
| `rare-identifier-ts2454` | belum dijalankan | belum dijalankan | Ditutup oleh identifier |
| `follow-up-yang-kedua` | **0 (gap)** | **0 (gap)** | Butuh history + lampiran |

Kolom "belum dijalankan" diisi setelah `bun test tests/eval/phase5` di
checkout lokal. Assertion sudah menetapkan arah: Stage B ≥ Stage A untuk
3 fixture pertama; fixture 4 dikunci = 0 sebagai pemicu implementasi
query rewriting di Phase 5.x.

## 3. Benchmark yang belum bisa dijalankan di sini

Butuh DB dengan >2000 chunk dalam satu sesi:

| Metrik | Metode | Status |
|---|---|---|
| recall@k untuk chunk lama (>2000) | Query manual vs gold | belum dijalankan |
| reciprocal rank gold | Ranked list vs gold | belum dijalankan |
| p95 latency retrieval | `rag.retrieve.v1` log | belum dijalankan |
| RAM peak per query | `process.memoryUsage` sebelum/sesudah | belum dijalankan |
| bytes read | `rag.vector.search.v1.bytesRead` | belum dijalankan |
| `scanLimitHit` rate | `rag.vector.search.v1.scanLimitHit` | belum dijalankan |
| Reranker delta recall | Bandingkan with/without flag | belum dijalankan |
| Query rewrite hit rate | `rag.retrieve.v1.queryRewrite` count | belum dijalankan |

Semua log sudah ditulis sejak patch ini. Cukup agregasi log untuk mengisi.

## 4. Keputusan

### 4.1 Baseline

**Tidak migrasi.** Baseline tetap Mongo (`ChunkVectorModel` + `$text` +
identifier channel + query rewrite). Alasan:

- RAM ~130 MB per query saat scan limit tercapai — besar tapi masih
  dalam batas satu node (Node.js heap default 512 MB di container
  kecil; naikkan bila perlu atau turunkan `RAG_VECTOR_SCAN_LIMIT`).
- Identifier channel menutup exact match tanpa infrastruktur baru.
- `scanLimitHit` baru diinstrumentasi; butuh data produksi sebelum
  memutuskan migrasi.
- Reranker opsional; baseline jalan tanpa LLM tambahan.

### 4.2 Perbaikan lanjutan tanpa layanan baru

1. **Query rewriting** (sudah implemented) — menutup fixture 4 bila
   `history` diisi dengan lampiran sebelumnya. Call site di
   `streamTurn.ts` harus meneruskan `history` (NEED).
2. **Reranker** (sudah implemented, default off) — mengaktifkan
   `RAG_RERANK_ENABLED=true` di staging untuk mengukur delta recall
   sebelum produksi.
3. **Turunkan scan limit** bila `scanLimitHit` tinggi dan RAM jadi
   masalah: `RAG_VECTOR_SCAN_LIMIT=1000` sebagai knob runtime.

### 4.3 Bila gap skala terbukti

Kriteria pemicu migrasi (semua selama ≥2 minggu):

- `rag.vector.search.v1.scanLimitHit === true` pada ≥10% query harian.
- `recall@8` untuk chunk berumur >7 hari turun <0.7 (manual).
- p95 retrieval >500 ms pada sesi dengan ≥5000 chunk.
- Tim setuju menanggung operational complexity layanan baru.

Kandidat migrasi (pilih **satu**):

| Opsi | Kelebihan | Kekurangan | Estimasi biaya |
|---|---|---|---|
| **Atlas Vector Search** | Tidak ada layanan baru; pakai Mongo Atlas yang sudah ada | Vendor lock-in; butuh Atlas M10+ | +$60/bulan per cluster M10 |
| **pgvector** | Postgres umum; ekosistem matang | Layanan baru; sinkronisasi Mongo↔Postgres | +$15–40/bulan (managed PG) |
| **Qdrant** | ANN cepat; hybrid native | Layanan baru; butuh backup & monitoring | +$25/bulan (cloud kecil) |

Semua opsi lewat `VectorStore` interface yang sudah ada (`search`,
`getVectorStore`), sehingga `retriever.ts` tidak berubah.

**Rencana migrasi (bila dipilih)**:

1. **Shadow-read** 2 minggu: `VectorStore.search` ganda (Mongo + baru),
   bandingkan recall@k & sim per query; log `rag.vector.shadow.v1`.
2. **Backfill resumable**: `scripts/phase5Backfill.ts` baca
   `ChunkVectorModel` per `_id` cursor, batch 500, upsert idempoten by
   chunkId. Checkpoint di collection `Phase5BackfillCursor`.
3. **Pembandingan**: ≥200 query terkurasi, metrik recall@8, p95, RAM,
   bytes. Rilis jika recall baru ≥ lama dan p95 tidak memburuk >20%.
4. **Rollback**: env `RAG_VECTOR_STORE=mongo|native` dibaca
   `getVectorStore()`. Default `mongo`; rollback = flip env + restart
   (no migration needed).

## 5. Status

| Item | Status |
|---|---|
| Identifier channel + weighted RRF | ✅ implemented |
| `sessionId` index di `Chunk` | ✅ implemented |
| Query rewriting (butuh `history`) | ✅ implemented (call site NEED) |
| Reranker top-k bounded (default off) | ✅ implemented |
| Metrik `scanLimitHit`, `rag.retrieve.v1`, `rag.rerank.v1` | ✅ implemented |
| Benchmark sintetis (4 fixture) | ✅ implemented, **belum dijalankan** |
| Benchmark real-session (>2000 chunk) | ❌ butuh DB |
| Migrasi Atlas/pgvector/Qdrant | ⏸ dipicu hanya bila gap terbukti |