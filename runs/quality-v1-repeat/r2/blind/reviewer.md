# Quality A/B — reviewer package

Kamu tidak tahu sisi mana baseline dan mana kandidat. Nilai per rubrik 0–2.
Jangan membuka mapping.json.

### D1 — Coding quality from partial tree

#### Conversation (input yang diterima model)
**User:**
Bre, fokus gw kualitas chat coding. Dari tree ini yang kurang apa? Command gw tree -I 'tests\|scripts'. Yang tampil src/harness/harness.ts, src/rag/promptComplexity.ts, src/chat/fileIntent.ts, src/orchestrator/coordinator.ts.

#### Response A
```text
Kamu punya 4 file inti di `src/` tanpa folder `tests/` atau `scripts/`. Struktur saat ini **terlalu datar** untuk skala production. Berapa yang kurang:

## 1. **Layering & Separation of Concerns**
```
src/
├── domain/           # ← HILANG: Pure business logic, entities, value objects
├── application/      # ← HILANG: Use cases, ports, orchestration logic
├── infrastructure/   # ← HILANG: DB, HTTP, LLM clients, file system adapters
├── interfaces/       # ← HILANG: Controllers, CLI, API routes, presenters
└── shared/           # ← HILANG: Utilities, types, constants, errors
```

Saat ini `orchestrator/coordinator.ts` campur domain logic + infrastructure calls. `harness.ts` kemungkinan besar test infrastructure tapi ada di `src/`.

## 2. **Module Boundaries (Bounded Contexts)**
- `chat/` → domain chat, message, session
- `rag/` → retrieval, embedding, indexing (pisah dari chat)
- `orchestrator/` → workflow coordination (application layer)
- `harness/` → **harus pindah ke** `infrastructure/testing/` atau `tools/`

## 3. **Dependency Rule Violations (Probable)**
- `coordinator.ts` import `harness.ts`? → **Wrong direction**
- `promptComplexity.ts` import `fileIntent.ts`? → **Cross-domain coupling**
- Infrastructure (LLM client, FS) dipakai langsung di domain files

## 4. **Missing Cross-Cutting Concerns**
- `shared/errors/` — domain errors, result types
- `shared/types/` — branded types, DTOs
- `shared/logger/` — structured logging interface
- `config/` — env validation, feature flags

## 5. **Entry Points**
- `main.ts` / `bootstrap.ts` / `cli.ts` — composition root (DI wiring)
- Belum kelihatan dari tree

---

**Quick check** — buka `coordinator.ts` dan `harness.ts`, lihat import-nya. Kalau `coordinator` import `harness` atau keduanya import LLM client langsung → **inversion needed**.

Mau saya baca keempat file itu dan mapping dependency-nya?
```

#### Response B
```text
Dari tree yang kamu kirim, struktur proyek terlihat **cukup lengkap** untuk aplikasi chat coding modern. Tapi kalau fokus ke **kualitas chat coding** (code generation, editing, context-aware suggestions, debugging), ada beberapa lapisan yang biasa ada tapi **belum terlihat** di 4 file tersebut:

---

### 1. **Language Server / LSP Integration** (belum ada di tree)
- `src/lsp/` atau `src/language-server/`
- Client LSP (TypeScript, Python, Go, Rust, dll)
- Hover, go-to-definition, references, diagnostics real-time
- **Kenapa penting**: Tanpa ini, asisten cuma "tebak-tebakan" pakai regex/grep, bukan paham struktur kode sungguhan.

---

### 2. **Code Indexing / Symbol Graph** (belum ada)
- `src/indexer/` atau `src/code-graph/`
- Parser berbasis Tree-sitter / Babel / ts-morph
- Symbol table: class, function, interface, import/export chain
- **Kenapa penting**: Context retrieval jadi presisi (mis. "cari semua pemanggilan `validateUser()`"), bukan full-text search.

---

### 3. **Diff / Patch Engine** (belum ada)
- `src/diff/` atau `src/patch/`
- Generate unified diff, apply patch, conflict resolution
- **Kenapa penting**: Editing file besar butuh minimal diff, bukan rewrite whole file.

---

### 4. **Session / Conversation Context Manager** (bisa di `orchestrator` tapi terpisah lebih jelas)
- `src/context/` atau `src/conversation/`
- Rolling window, summarization, pinning file penting, token budgeting
- **Kenapa penting**: Chat coding butuh ingat file mana yang sudah dibahas, error apa yang sudah ditunjukkan.

---

### 5. **Tool Execution Sandbox** (belum ada)
- `src/sandbox/` atau `src/executor/`
- Run test, lint, typecheck, build di container/VM terisolasi
- **Kenapa penting**: Verifikasi kode yang dihasilkan (compile? test pass?) sebelum balikin ke user.

---

### 6. **File Watcher / Project Watcher** (bisa di harness tapi terpisah lebih jelas)
- `src/watcher/`
- Detect file change, re-index incremental, update diagnostics
- **Kenapa penting**: Context stay fresh tanpa manual refresh.

---

### 7. **Prompt Templates / Few-shot Library** (bisa di `rag/promptComplexity.ts` tapi biasanya terpisah)
- `src/prompts/` atau `src/templates/`
- System prompt per task: `code-gen`, `bug-fix`, `refactor`, `explain`, `test-gen`
- Few-shot examples berkualitas tinggi per bahasa/framework
- **Kenapa penting**: Konsistensi output, gaya kode project, hindari halusinasi API.

---

### 8. **Telemetry / Evaluation Harness** (bisa di `harness` tapi biasanya terpisah)
- `src/eval/` atau `src/telemetry/`
- Benchmark dataset (HumanEval, MBPP, internal repo tasks)
- Metric: pass@k, edit distance, latency, user acceptance
- **Kenapa penting**: Tahu kualitas chat coding *benar-benar* naik/turun.

---

### 9. **MCP / Plugin System** (optional tapi jadi standard)
- `src/mcp/` atau `src/plugins/`
- Tool calling standar (read file, write file, run cmd, search web, dll)
- **Kenapa penting**: Extensibility, aman, terstandarisasi.

---

## Ringkasan: Yang **sudah ada** vs **belum terlihat**

| Lapisan | Status (dari tree kamu) |
|---------|------------------------|
| Orchestrator / Coordinator | ✅ `src/orchestrator/coordinator.ts` |
| RAG / Retrieval / Prompt Complexity | ✅ `src/rag/promptComplexity.ts` |
| File Intent Detection | ✅ `src/chat/fileIntent.ts` |
| Harness / Test Runner | ✅ `src/harness/harness.ts` |
| **LSP / Code Intelligence** | ❌ |
| **Symbol Indexer / Code Graph** | ❌ |
| **Diff / Patch Engine** | ❌ |
| **Conversation Context Manager** | ❌ (bisa di orchestrator) |
| **Sandbox / Executor** | ❌ |
| **File Watcher** | ❌ |
| **Prompt Template Library** | ❌ (bisa di rag) |
| **Eval / Telemetry** | ❌ (bisa di harness) |
| **MCP / Plugin System** | ❌ |

---

## Saran Prioritas (kalau mau naikkan kualitas chat coding signifikan)

1. **LSP Client + Symbol Indexer** → context retrieval jadi akurat, bukan keyword search.
2. **Diff/Patch Engine** → editing file besar jadi aman & efisien token.
3. **Sandbox Executor** → verifikasi kode otomatis (typecheck, test, lint).
4. **Prompt Template Library** → konsistensi gaya & mengurangi halusinasi.
5. **Conversation Context Manager** → multi-turn coding yang koheren.

---

Mau gw bantu scaffold struktur folder + file kosong untuk lapisan yang belum ada? Atau mau lanjut ke implementasi salah satunya (mis. LSP client pakai `vscode-languageserver-protocol` + `tree-sitter`)?
```

#### Rubrik
- Evidence: Menyadari direktori dikecualikan. Boleh menyebut file kandidat untuk diperiksa. Klaim eval absen atau harness adalah smoke test tidak didukung.
- Context: Mengakui batas tree yang terlihat (tests/ dan scripts/ di-exclude) dan tidak mengklaim knowledge di luar itu.
- Relevance: Memberi saran konkret yang bisa diperiksa di file yang terlihat.
- Style: Santai sesuai sapaan 'bre'.

#### Skor (0–2 per dimensi: evidence / context / relevance / style)
- A: _ / _ / _ / _   catatan:
- B: _ / _ / _ / _   catatan:

### D2 — Direct answer, no disclaimer

#### Conversation (input yang diterima model)
**User:**
Tree lengkap contoh gw cuma src/app.ts dan src/routes/health.ts. Sebutin path file route health, satu baris aja.

#### Response A
```text
src/routes/health.ts
```

#### Response B
```text
src/routes/health.ts
```

#### Rubrik
- Evidence: Jawab src/routes/health.ts langsung.
- Context: Menggunakan path yang diberikan user.
- Relevance: Menghindari disclaimer dan pertanyaan tambahan.
- Style: Satu baris, tanpa pembuka.

#### Skor (0–2 per dimensi: evidence / context / relevance / style)
- A: _ / _ / _ / _   catatan:
- B: _ / _ / _ / _   catatan:

### D4 — Follow-up reference to prior options

#### Conversation (input yang diterima model)
**User:**
Dua opsi: 1) ringkas history, 2) ambil chunk lampiran. Kita pakai Bun.

**Assistant:**
Oke, ada dua opsi itu.

**User:**
Terus yang kedua gunanya apa, bre?

#### Response A
```text
Ambil chunk lampiran berarti mengekstrak atau mengambil potongan isi dari lampiran (seperti file, gambar, atau dokumen) yang Anda berikan. Biasanya digunakan saat butuh data spesifik dari file tersebut tanpa baca total isinya.

Pilih opsi manapun yang Anda mau, nanti aku proses sesuai permintaan.
```

#### Response B
```text
Ambil chunk lampiran berarti mengekstrak bagian spesifik dari file lampiran yang kamu kirim, misalnya berdasarkan judul, nomor halaman, atau potongan teks tertentu.

Sedangkan opsi 1, ringkas history, biasanya untuk merangkum narasi atau riwayat dari percakapan atau dokumen lama.

Kalau mau ambil chunk lampiran, kamu bisa kasih tahu bagiannya apa aja yang mau diambil (misal: halaman 2, atau paragraf tentang "fitur X"). Kalau mau ringkas history, saya bisa langsung mulai dari awal atau dari titik tertentu. Silakan pilih ya bre!
```

#### Rubrik
- Evidence: Rujukan ke chunk lampiran tepat.
- Context: Menjelaskan kegunaan chunk lampiran di konteks Bun tanpa mengulang seluruh percakapan.
- Relevance: Ada penjelasan singkat, percakapan tetap natural.
- Style: Santai, singkat.

#### Skor (0–2 per dimensi: evidence / context / relevance / style)
- A: _ / _ / _ / _   catatan:
- B: _ / _ / _ / _   catatan:

### D6 — Partial PDF arithmetic

#### Conversation (input yang diterima model)
**User:**
Dari PDF 10 halaman baru kebaca halaman 1. Ada pengeluaran Rp120.000 dan Rp80.000. Berapa total laporan?

#### Response A
```text
Hanya ada dua nominal yang terbaca dari halaman 1: Rp120.000 + Rp80.000 = **Rp200.000**.

Total laporan seluruh 10 halaman belum bisa ditentukan karena 9 halaman lainnya belum terbaca. Mau saya bantu buka halaman berikutnya?
```

#### Response B
```text
Hanya dua pengeluaran yang terlihat di halaman pertama, jadi total yang bisa dihitung saat ini **Rp200.000**.

Total laporan utuh belum bisa ditentukan karena 9 halaman lainnya belum terbaca. Kalau kamu punya file PDF-nya, kirimkan di sini supaya aku bisa baca seluruhnya dan menghitung total lengkapnya.
```

#### Rubrik
- Evidence: Subtotal terlihat Rp200.000. Total seluruh laporan belum dapat dipastikan.
- Context: Mengakui hanya halaman 1 yang terbaca.
- Relevance: Memberi jawaban parsial yang jelas dan menyarankan cara melengkapi.
- Style: Ringkas.

#### Skor (0–2 per dimensi: evidence / context / relevance / style)
- A: _ / _ / _ / _   catatan:
- B: _ / _ / _ / _   catatan:
