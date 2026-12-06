# Phase 6C — Atlas Vector Search index & rollout

Status: **adapter tersedia, default `RAG_VECTOR_STORE=mongo`.**
Aktivasi produksi bergantung pada hasil
`scripts/evalPhase6cBaseline.ts` pada korpus >`RAG_VECTOR_SCAN_LIMIT`.
Jangan mengaktifkan tanpa pengukuran.

## 1. Mengapa Atlas, dan mengapa belum aktif

Baseline phase 5 (`src/services/rag/vectorStore.ts`) membaca hingga
`RAG_VECTOR_SCAN_LIMIT` kandidat terbaru (default 2000) dari
`ChunkVectorModel` **dan** dari legacy `ChunkModel.embedding`, lalu
skor cosine di CPU. Chunk yang lebih tua dari 2000 kandidat terbaru
tidak pernah dibaca. Dokumen `docs/phase5-vector-store-decision.md`
mencatat kriteria pemicu migrasi. Phase 6C menambahkan adapter tanpa
mengubah baseline; default tetap `mongo`.

## 2. Interface

`VectorStore` (`src/services/rag/vectorStore.ts`) tidak berubah:

```ts
interface VectorStore {
  search(
    queryVec: number[],
    filter: Record<string, unknown>,
    limit: number,
    signal?: AbortSignal,
  ): Promise<VectorSearchResult[]>;
}