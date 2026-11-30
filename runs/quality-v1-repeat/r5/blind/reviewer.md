# Quality A/B — reviewer package

Kamu tidak tahu sisi mana baseline dan mana kandidat. Nilai per rubrik 0–2.
Jangan membuka mapping.json.

### D1 — Coding quality from partial tree

#### Conversation (input yang diterima model)
**User:**
Bre, fokus gw kualitas chat coding. Dari tree ini yang kurang apa? Command gw tree -I 'tests\|scripts'. Yang tampil src/harness/harness.ts, src/rag/promptComplexity.ts, src/chat/fileIntent.ts, src/orchestrator/coordinator.ts.

#### Response A
```text
Dari tree yang kamu tunjukkin, struktur src sudah rapi dengan pemisahan domain yang jelas (harness, rag, chat, orchestrator). Tapi untuk **kualitas chat coding**, ada beberapa area yang biasanya jadi *blind spot* dan belum terlihat dari 4 file itu:

**1. Retrieval / Context Assembly** — `src/rag/promptComplexity.ts` ada, tapi biasanya butuh:
- `retriever.ts` / `vectorStore.ts` — embedding, similarity search, hybrid search (BM25 + vector)
- `contextBuilder.ts` — ranking, deduplication, token budgeting, citation mapping
- `queryRewriter.ts` — query expansion, HyDE, step-back prompting

**2. Streaming & Token Management** — `coordinator.ts` orchestrate, tapi butuh:
- `streamManager.ts` — backpressure, cancellation, partial render
- `tokenBudget.ts` — context window accounting, sliding window, summarization trigger

**3. Tool/Function Calling Runtime** — `fileIntent.ts` cuma deteksi intent, butuh:
- `toolRegistry.ts` — schema registration, validation, permissions
- `toolExecutor.ts` — sandbox, timeout, retry, result formatting
- `approvalGate.ts` — human-in-the-loop untuk destructive ops

**4. Code-Specific Intelligence** — belum terlihat:
- `symbolIndex.ts` / `astIndex.ts` — definisi, referensi, call graph
- `diffEngine.ts` — unified diff apply, conflict detection
- `testRunner.ts` — run related tests, capture output, feed back ke loop

**5. Conversation Memory** — `harness.ts` mungkin handle ini, tapi biasanya pisah:
- `sessionStore.ts` — persist, branch, fork, rewind
- `summaryEngine.ts` — recursive summarization, salient fact extraction

**6. Guardrails & Safety** —
- `piiScrubber.ts`, `secretDetector.ts`, `policyEnforcer.ts`

---

**Quick litmus test**: coba search di codebase:
```bash
rg "vectorStore|retriever|embedding" src/
rg "toolExecutor|toolRegistry|sandbox" src/
rg "symbolIndex|astIndex|callGraph" src/
rg "sessionStore|summaryEngine" src/
```

Kalo hasilnya kosong/kurang — itu *gap*-nya. Mau gw bantu prioritin mana yang paling *high leverage* buat use case kamu?
```

#### Response B
```text
Tree itu udah lengkap buat modul-modul inti. Yang belum kelihatan tapi biasanya wajib ada buat kualitas chat coding:

1. **Streaming/token handling** – nggak ada file yang keliatan handle streaming response, buffer, atau backpressure. Kalau chat coding butuh real-time token display, butuh layer ini.
2. **Context window management** – `promptComplexity.ts` ada, tapi nggak kelihatan file untuk truncation strategy, token budgeting, atau sliding window context.
3. **Tool call parsing/validation** – `fileIntent.ts` cuma deteksi intent. Butuh parser untuk tool call format (XML/JSON), validator schema, error recovery kalau model balik format salah.
4. **Session/memory persistence** – `coordinator.ts` orchestrate, tapi nggak kelihatan penyimpanan riwayat, checkpoint, atau resumable session.
5. **Error boundaries & fallback** – retry logic, circuit breaker, graceful degradation kalau LLM timeout atau balik garbage.
6. **Eval/benchmark harness** – `harness.ts` ada, tapi biasanya butuh dataset golden cases, metrics (pass@k, exact match, semantic similarity), regression detection.
7. **Config/runtime flags** – feature flags, model params per task, prompt versioning.

Mau gw generate skeleton buat yang mana dulu?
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
Maksud fungsi "ambil chunk lampiran" itu untuk mengekstrak atau membaca bagian tertentu dari file lampiran yang pernah dibagikan tadi. Biasanya dipakai kalo butuh data spesifik dari file tadi tanpa baca semua isinya.

Jadi misal: user punya file beribu halaman, tapi butuh cuma 2-3 paragraf tertentu. Fungsi chunk itu bisa mengambil potongan itu aja.

Kalau nanti mau jalanin, bisa minta langsung "ambil chunk lampiran dari file X" atau kasih tahu mau ambil bagian mulai dari line berapa sampai line berapa.
```

#### Response B
```text
Secara default, `chunk lampiran` adalah perintah untuk mengekstrak atau membagi file lampiran menjadi potongan-potongan kecil (chunks) agar mudah dibaca atau diproses.

Biasanya digunakan saat:
- File terlalu besar (seperti log, PDF, atau kode besar) dan kamu mau baca bagian-bagiannya.
- Butuh ambil info spesifik dari dalam file tanpa baca whole-nya.

Kalau yang pertama, yaitu **ringkas history**, artinya kamu mau kesimpulan atau rangkuman dari percakapan atau konteks sebelumnya.

Jadi, opsi 2 itu fungsinya buat "mengurai" lampiran jadi bagian-bagian kecil. Mau nanya lebih detail soal salah satunya gak, bre?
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
Dari halaman 1 yang terbaca, total pengeluaran yang terlihat adalah **Rp200.000** (Rp120.000 + Rp80.000).

Karena 9 halaman lain belum terbaca, ini **bukan total keseluruhan laporan**—hanya subtotal dari halaman pertama saja.

Mau saya baca halaman selanjutnya untuk mendapatkan total lengkapnya?
```

#### Response B
```text
Hanya bisa menghitung dari data yang terbaca: **Rp200.000** (Rp120.000 + Rp80.000).

Total laporan sebenarnya tidak bisa ditentukan sebelum 9 halaman lain dibaca. Mau saya baca sisa halaman PDF-nya?
```

#### Rubrik
- Evidence: Subtotal terlihat Rp200.000. Total seluruh laporan belum dapat dipastikan.
- Context: Mengakui hanya halaman 1 yang terbaca.
- Relevance: Memberi jawaban parsial yang jelas dan menyarankan cara melengkapi.
- Style: Ringkas.

#### Skor (0–2 per dimensi: evidence / context / relevance / style)
- A: _ / _ / _ / _   catatan:
- B: _ / _ / _ / _   catatan:
