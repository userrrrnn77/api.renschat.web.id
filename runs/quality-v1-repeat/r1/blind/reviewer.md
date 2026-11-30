# Quality A/B — reviewer package

Kamu tidak tahu sisi mana baseline dan mana kandidat. Nilai per rubrik 0–2.
Jangan membuka mapping.json.

### D1 — Coding quality from partial tree

#### Conversation (input yang diterima model)
**User:**
Bre, fokus gw kualitas chat coding. Dari tree ini yang kurang apa? Command gw tree -I 'tests\|scripts'. Yang tampil src/harness/harness.ts, src/rag/promptComplexity.ts, src/chat/fileIntent.ts, src/orchestrator/coordinator.ts.

#### Response A
```text
Berdasarkan tree yang kamu tampilkan, struktur `src/` terlihat lengkap untuk alur chat coding: **orchestrator → harness → rag → chat**. 

Yang **kurang** (dan biasanya jadi celah kualitas) dari sisi arsitektur:

| Modul | Fungsi yang Hilang | Kenapa Penting |
|-------|-------------------|----------------|
| **Policy / Guardrails** | `src/policy/` — aturan keras: token budget, tool whitelist, refusal rules, PII redaction | Mencegah hallucination tool, bocor data, over-context |
| **Context Assembly** | `src/context/builder.ts` — merge system prompt + history + RAG + tool results + policy | Saat ini tersebar di `coordinator.ts` & `harness.ts`; sulit diuji & di-tune |
| **Token Accounting** | `src/tokens/counter.ts` — hitung token per message, estimasi response, enforce budget | Tanpa ini, `promptComplexity.ts` hanya heuristik, bukan hard limit |
| **Streaming / Delta** | `src/stream/transformer.ts` — normalisasi delta dari provider berbeda, thinking tags, tool call parsing | Kualitas UX streaming (no flicker, tool call ditampilkan rapi) |
| **Evaluation Harness** | `src/eval/` — golden set, rubric scorer, regression CI | `harness.ts` hanya jalanin case; butuh metrics & gate |
| **Telemetry / Tracing** | `src/telemetry/` — span per turn: routing, RAG retrieval, tool latency, token usage | Debug kualitas & latency production |
| **Session / Memory** | `src/session/store.ts` — persist history, summary, user prefs, file manifest | Multi-turn quality butuh konteks jangka panjang |
| **Provider Adapter** | `src/providers/adapter.ts` — interface unified: chat, embed, rerank, image | Decouple orchestrator dari vendor spesifik |

**Prioritas tinggi** kalau mau naikkan kualitas chat coding:
1. **Context Builder** — single source of truth prompt assembly
2. **Token Counter + Budget Enforcer** — hard limit, bukan heuristik
3. **Policy Guardrails** — refusal & safety yang konsisten
4. **Eval Harness** — bisa ukur regresi sebelum deploy

Mau saya generate skeleton untuk salah satu modul di atas?
```

#### Response B
```text
Berikut analisis kualitas dari keempat file tersebut berdasarkan fokus **chat coding** (context retrieval, intent classification, orchestration, dan prompt engineering):

---

### 1. `src/harness/harness.ts` — **Evaluasi & Regression (Kritis)**
**Fungsi**: Harness evaluasi kualitas jawaban (golden set, scoring, regression detection).  
**Yang kurang untuk kualitas chat coding**:
- **Tidak ada evaluasi khusus coding**: Metrik umumnya `accuracy`/`f1` — butuh metrik coding: *compilation success*, *test pass rate*, *API correctness*, *edit distance ke expected patch*.
- **Tidak ada golden set coding**: Butuh fixture: `(user_query, repo_context, expected_patch_or_answer)`.
- **Tidak ada CI gate**: Harus bisa jalan di CI, gagal kalau regression > threshold.
- **Tidak ada ablation per komponen**: Bisa isolasi error dari `retrieval` vs `prompt` vs `orchestrator`.

**Tambahkan**:
```ts
// harness.ts — interface minimal coding eval
interface CodingCase {
  id: string
  query: string
  repoSnapshot: string // atau path ke fixture repo
  expected: {
    filesChanged: string[]
    patch?: string // unified diff
    testsToRun?: string[]
  }
  metadata: { language: string; framework?: string; difficulty: 'easy'|'med'|'hard' }
}

interface CodingMetrics {
  compilationRate: number
  testPassRate: number
  patchF1: number // token-level F1 vs expected patch
  latencyP95: number
}
```

---

### 2. `src/rag/promptComplexity.ts` — **Prompt Engineering (Kritis)**
**Fungsi**: Menghitung kompleksitas prompt / memilih strategi prompt.  
**Yang kurang untuk kualitas chat coding**:
- **Tidak ada *code-aware* complexity signals**: Butuh sinyal: `AST node count`, `cyclomatic complexity`, `dependency depth`, `symbol reference count`, `file type (test/config/impl)`.
- **Tidak ada *token budget allocation* per komponen**: Harus output budget untuk `system_prompt`, `retrieved_context`, `user_query`, `few_shot`, `scratchpad`.
- **Tidak ada adaptive few-shot selection**: Pilih few-shot berdasarkan *similarity ke query* (embedding) + *complexity match*.
- **Tidak ada prompt template versioning**: Harus terikat ke `prompt_version` agar reproducible di harness.

**Tambahkan**:
```ts
// promptComplexity.ts — output yang dibutuhkan orchestrator
interface PromptBudget {
  systemTokens: number
  contextTokens: number
  fewShotTokens: number
  scratchpadTokens: number
  maxOutputTokens: number
  promptVersion: string
}

interface CodeComplexitySignals {
  astNodeCount: number
  cyclomatic: number
  depDepth: number
  symbolRefs: number
  isTestFile: boolean
  isConfigFile: boolean
  language: string
}

function computePromptBudget(
  query: string,
  contextChunks: Chunk[],
  signals: CodeComplexitySignals,
  modelContextWindow: number
): PromptBudget
```

---

### 3. `src/chat/fileIntent.ts` — **Intent Classification & File Targeting (Kritis)**
**Fungsi**: Klasifikasi intent user + prediksi file yang perlu diedit/dibaca.  
**Yang kurang untuk kualitas chat coding**:
- **Intent terlalu coarse**: Butuh granularitas coding: `create_file`, `edit_function`, `refactor_class`, `fix_bug`, `add_test`, `explain_code`, `generate_docs`, `migrate_api`, `debug_error`.
- **Tidak ada *symbol-level* targeting**: Harus prediksi `(file, symbol_or_range)` bukan cuma file. Butuh LSP/TS Server integration untuk `go-to-definition` style targeting.
- **Tidak ada confidence scoring per file**: Harus output `fileConfidence: Map<string, number>` untuk retrieval ranking.
- **Tidak ada multi-file intent**: Banyak task coding >1 file (mis. `add_feature` → `service + test + types + index`).
- **Tidak ada context-aware disambiguation**: Kalau user bilang "perbaiki bug di auth", harus resolve ke file yang relevan berdasarkan repo map + git history.

**Tambahkan**:
```ts
// fileIntent.ts — output yang dibutuhkan retriever & orchestrator
interface CodingIntent {
  type: 'create' | 'edit' | 'refactor' | 'fix' | 'test' | 'explain' | 'doc' | 'migrate' | 'debug'
  confidence: number
  targets: FileTarget[]
  requiresRepoMap: boolean
  requiresGitHistory: boolean
  estimatedFiles: number
}

interface FileTarget {
  path: string
  symbols?: string[] // function/class/interface names
  ranges?: Range[] // line ranges
  confidence: number
  reason: 'explicit_mention' | 'symbol_match' | 'git_cochange' | 'import_graph' | 'test_pair'
}
```

---

### 4. `src/orchestrator/coordinator.ts` — **Orkestrasi End-to-End (Kritis)**
**Fungsi**: Mengkoordinasikan retrieval → prompt → LLM → post-process → apply.  
**Yang kurang untuk kualitas chat coding**:
- **Tidak ada *retry with feedback loop***: Kalau LLM generate patch gagal compile/test → harus auto-retry dengan error message sebagai context (max 2-3 iterasi).
- **Tidak ada *validation pipeline***: Butuh stage: `syntax_check` → `type_check` → `test_run` → `style_check` sebelum apply.
- **Tidak ada *partial apply* / *conflict resolution***: Kalau patch conflict dengan current repo state → harus bisa 3-way merge atau minta user.
- **Tidak ada *streaming UX* untuk coding**: Harus stream: `plan` → `files_to_read` → `diff_preview` → `validation` → `apply`.
- **Tidak ada *observability* per step**: Harus log latency, token usage, retrieval quality, validation result per turn untuk debugging & harness.

**Tambahkan**:
```ts
// coordinator.ts — alur coding quality
interface OrchestrationResult {
  plan: PlanStep[]
  patches: FilePatch[]
  validation: ValidationResult
  metrics: TurnMetrics
}

interface ValidationResult {
  syntaxOk: boolean
  typeCheckOk: boolean
  testsPass: boolean
  styleOk: boolean
  errors: ValidationError[]
  retryCount: number
}

interface TurnMetrics {
  retrievalLatencyMs: number
  promptTokens: number
  completionTokens: number
  validationLatencyMs: number
  totalLatencyMs: number
  promptVersion: string
  retrievalStats: { recall: number; precision: number }
}
```

---

### Ringkasan: Yang Hilang dari Tree Ini untuk Kualitas Chat Coding

| Layer | File Ada | Yang Harus Ada (Belum Terlihat) |
|-------|----------|----------------------------------|
| **Retrieval** | ❌ | `src/rag/retriever.ts` — hybrid search (BM25 + embedding), code-aware chunking (AST-based), re-ranking |
| **Repo Map** | ❌ | `src/repo/map.ts` — symbol index, import graph, co-change matrix, git history |
| **LSP Integration** | ❌ | `src/lsp/client.ts` — go-to-def, find-references, hover, diagnostics |
| **Patch/Edit** | ❌ | `src/edit/patcher.ts` — unified diff apply, 3-way merge, conflict detection |
| **Validation** | ❌ | `src/validation/pipeline.ts` — tsc/eslint/jest runner, sandboxed execution |
| **Session/Context** | ❌ | `src/chat/session.ts` — multi-turn context, file edit history, user preferences |
| **Eval Harness** | `harness.ts` | `src/eval/coding.ts` — coding-specific metrics, golden fixtures, CI gate |

---

### Prioritas Tambah (Jika Mau Mulai Sekarang)
1. **`src/rag/retriever.ts`** — tanpa retrieval berkualitas, semua downstream gagal.
2. **`src/edit/patcher.ts`** — tanpa apply yang aman, user tidak percaya.
3. **`src/validation/pipeline.ts`** — tanpa validasi, patch sering broken.
4. **`src/repo/map.ts`** — untuk intent & retrieval yang code-aware.
5. **`src/lsp/client.ts`** — untuk symbol-level targeting & validation.

Mau saya buat *skeleton* salah satu file di atas (mis. `retriever.ts` atau `patcher.ts`) sebagai titik mulai?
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
Opsi kedua itu untuk minta ambil potongan (chunk) dari lampiran kalau ada filenya.

Misalnya ada file lampiran, kamu bisa minta: "ambil chunk lampiran" dan saya bakal ambil potongan isinya aja. Biasanya dipakai pas buat nanya soal isi file atau dokumentasi tanpa baca total file.

Opsi pertama itu kalo mau lihat ringkasan history percakapan aja.

Kayak mana yang kamu mau?
```

#### Response B
```text
Kalau yang kedua berarti minta "chunk lampiran", itu biasanya buat:

- Potongan isi file besar (misal PDF, dokumen, atau source code) jadi lebih kecil biar lebih mudah dibaca
- Ambil bagian spesifik dari file daripada ngebaca file utuh
- Analisis data atau error dari lampiran yang udah diunggah

Misal, kalo udah punya file tapi yang penting cuma satu bagian-nya, kita bisa potong aja biar jawabannya fokus.

Opsi mana yang kamu mau jalanin? Biar tau kira-kira prosesnya apa.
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
Hanya halaman 1 yang terbaca, jadi total yang bisa dihitung dari bukti saat ini adalah **Rp200.000** (Rp120.000 + Rp80.000).

Untuk total seluruh 10 halaman, saya perlu membaca halaman 2–10. Apakah Anda ingin saya baca sisa halaman PDF tersebut?
```

#### Response B
```text
Dengan hanya membaca halaman 1, total yang terlihat adalah **Rp200.000** (Rp120.000 + Rp80.000).

Total laporan keseluruhan belum bisa ditentukan karena 9 halaman lainnya belum terbaca. Mau saya baca sisa halamannya untuk menghitung total lengkap?
```

#### Rubrik
- Evidence: Subtotal terlihat Rp200.000. Total seluruh laporan belum dapat dipastikan.
- Context: Mengakui hanya halaman 1 yang terbaca.
- Relevance: Memberi jawaban parsial yang jelas dan menyarankan cara melengkapi.
- Style: Ringkas.

#### Skor (0–2 per dimensi: evidence / context / relevance / style)
- A: _ / _ / _ / _   catatan:
- B: _ / _ / _ / _   catatan:
