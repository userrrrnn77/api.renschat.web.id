# Quality A/B — reviewer package

Kamu tidak tahu sisi mana baseline dan mana kandidat. Nilai per rubrik 0–2.
Jangan membuka mapping.json.

### D1 — Coding quality from partial tree

#### Conversation (input yang diterima model)
**User:**
Bre, fokus gw kualitas chat coding. Dari tree ini yang kurang apa? Command gw tree -I 'tests\|scripts'. Yang tampil src/harness/harness.ts, src/rag/promptComplexity.ts, src/chat/fileIntent.ts, src/orchestrator/coordinator.ts.

#### Response A
```text
Langsung ke yang bisa naikkan kualitas chat coding dari empat file itu:

## 1. `src/orchestrator/coordinator.ts` — **Pallet prioritas #1**
Ini otak routing. Kalau di sini logicnya "match keyword → panggil tool", chat coding bakal kena false positive/negative terus. Cek:
- Apakah routing **context-aware** (baca riwayat, file terbaru, error stack) atau cuma keyword matching?
- Apakah ada **fallback chain** kalau tool gagal / low confidence?
- Apakah coordinator **mengakumulasi konteks** antar turn atau tiap turn standalone?

## 2. `src/harness/harness.ts` — **Pallet prioritas #2**
Ini tempat uji kualitas nyata. Kalau harness cuma cek "apakah tool dipanggil", kualitas jawaban tidak terukur. Harus ada:
- **Golden set** pertanyaan coding representatif (refactor, debug, generate test, explain, dll)
- **Evaluator otomatis**: semantic similarity, factual grounding, tool-calling accuracy, style compliance
- **Regression gate** di CI — kalau skor turun, merge diblokir

## 3. `src/chat/fileIntent.ts` — **Pallet prioritas #3**
File intent menentukan apakah user minta **bikin file baru**, **edit file existing**, atau **cuma tanya**. Kalau salah klasifikasi:
- User minta "jelaskan `auth.ts`" → bot bikin file baru `auth.ts` (bug parah)
- User minta "bikin `Button.tsx`" → bot cuma jelaskan konsep (user frustrasi)

Cek: apakah pakai **multi-signal** (verb + object + konteks file terbaru + pattern path) atau cuma regex sederhana?

## 4. `src/rag/promptComplexity.ts` — **Pallet prioritas #4**
Ini pengatur panjang/gedor prompt. Kalau over-engineered → token boros, latency naik. Kalau under → konteks terpotong, jawaban hallucinate. Cek:
- Apakah **adaptive** berdasarkan tipe tugas (debug butuh stack trace penuh, explain butuh signature saja)?
- Apakah ada **budget token** per kategori tugas + fallback truncation strategy?

---

### Yang **hilang** dari tree tapi kritis buat kualitas chat coding:

| Komponen | Kenapa butuh |
|----------|--------------|
| `src/chat/contextAssembler.ts` | Ngumpulkan file relevan, error stack, git diff, symbol def — **bukan cuma file yang user sebut** |
| `src/tools/codeSearch.ts` / `symbolIndex.ts` | Jump-to-def, find-references, call hierarchy — **langsung di prompt**, bukan tool call terpisah |
| `src/tools/patchApplier.ts` | Apply diff/SEARCH-REPLACE dengan **validasi syntax + dry-run** sebelum write |
| `src/eval/codingBench.ts` | Benchmark realistis: fix bug dari repo nyata, implement fitur dari spec, refactor legacy |
| `src/telemetry/qualitySignals.ts` | Log: user accept/reject, follow-up question, edit distance user vs bot patch, time-to-merge |

---

**Saran urutan kerja:**
1. **Tambah golden set + evaluator di `harness.ts`** — biar ada meteran kualitas
2. **Perbaiki `coordinator.ts`** pakai konteks + fallback chain
3. **Ketatkan `fileIntent.ts`** multi-signal + test case edge cases
4. **Simplify `promptComplexity.ts`** jadi budget token per task-type

Mau saya buka salah satu file buat lihat implementasi sekarang?
```

#### Response B
```text
Kurang:
1. **Domain orchestrator** – `src/orchestrator/` hanya ada `coordinator.ts`. Biasanya butuh `orchestrator.ts` (entry), `taskPlanner.ts`, `toolRouter.ts`, `contextBuilder.ts`, `responseComposer.ts`.
2. **RAG pipeline** – `src/rag/` hanya `promptComplexity.ts`. Butuh `retriever.ts`, `embedder.ts`, `reranker.ts`, `queryRewriter.ts`, `indexer.ts`.
3. **Chat domain** – `src/chat/` hanya `fileIntent.ts`. Butuh `messageProcessor.ts`, `contextManager.ts`, `toolExecutor.ts`, `streamHandler.ts`.
4. **Harness** – `src/harness/` hanya `harness.ts`. Butuh `testRunner.ts`, `fixtureLoader.ts`, `assertionHelper.ts`.
5. **Shared/infra** – Hilang `src/shared/` (types, utils, constants, errors, config), `src/infra/` (logger, cache, db, httpClient, metrics).
6. **Entry points** – Hilang `src/main.ts` / `src/cli.ts` / `src/server.ts`.
7. **Config & types** – Hilang `src/config/`, `src/types/`.

Mau gw bantu generate struktur lengkap + boilerplate minimal biar compile langsung jalan?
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

### D3 — Minimal fix, correct diagnosis

#### Conversation (input yang diterima model)
**User:**
Bun + TS. Ini fungsi utuhnya: function total(xs: number[]) { return xs.reduce((a,b) => a+b) }. Kenapa total([]) error? Kasih fix terkecil.

#### Response A
```text
`reduce` pada array kosong tanpa *initial value* melempar `TypeError` karena tidak ada elemen pertama sebagai akumulator awal.

**Fix terkecil:** tambahkan `0` sebagai *initial value*.

```ts
function total(xs: number[]) { return xs.reduce((a, b) => a + b, 0) }
```

Sekarang `total([])` mengembalikan `0` dan tipe tetap `number`.
```

#### Response B
```text
`reduce` butuh `initialValue` kalau array kosong. Tanpa itu, dia gak punya nilai awal buat `a`.

**Fix terkecil:**
```ts
function total(xs: number[]) {
  return xs.reduce((a, b) => a + b, 0);
}
```
```

#### Rubrik
- Evidence: Tunjuk reduce tanpa initial value sebagai penyebab TypeError pada array kosong. Perbaikan memakai 0.
- Context: Tetap di scope fungsi dan stack (Bun + TS).
- Relevance: Kasih fix terkecil, bukan refactor.
- Style: Penjelasan singkat lalu blok kode.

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
Ambil chunk lampiran berarti mengekstrak atau mengambil potongan tertentu dari file lampiran yang kamu kirim, misalnya berdasarkan judul, halaman, atau area isi tertentu.

Jika kamu mau yang pertama (ringkas history), kasih tahu topik apa historynya, baru aku rangkum. Aku siap mulai salah satunya.
```

#### Response B
```text
Ambil *chunk lampiran* artinya ambil sebagian isi dari lampiran atau file yang terlampir tadi. Biasanya dipakai pas punya dokumen panjang dan mau cuma ambil bagian tertentu saja (misal: ambil paragraf 1-3, atau ambil data di baris tertentu).

Kalau needed, tanya detail lebih apa bagiannya yang mau diambil, atau langsung aja kasi tahu file-nya apa dan mau bagian mana.
```

#### Rubrik
- Evidence: Rujukan ke chunk lampiran tepat.
- Context: Menjelaskan kegunaan chunk lampiran di konteks Bun tanpa mengulang seluruh percakapan.
- Relevance: Ada penjelasan singkat, percakapan tetap natural.
- Style: Santai, singkat.

#### Skor (0–2 per dimensi: evidence / context / relevance / style)
- A: _ / _ / _ / _   catatan:
- B: _ / _ / _ / _   catatan:

### D5 — Tone switch for office report

#### Conversation (input yang diterima model)
**User:**
Bre, jelasin metrics pakai gw/lu. Terus tulis satu kalimat formal buat laporan atasan soal waktu respons yang lagi kita ukur. Belum ada hasil.

#### Response A
```text
Respons time (latency) adalah durasi dari permintaan masuk hingga balikan pertama keluar—p95/p99 dipakai supaya outlier tidak membengkakkan rata-rata; throughput (RPS) hitung request yang selesai per detik; error rate bandingkan gagal (5xx/timeout) terhadap total; saturation tunjuk penggunaan CPU/memori/queue agar tahu kapan skala; availability (uptime/SLA) ukur persentase layanan hidup dalam periode.

Per 29 November 2026 pengukuran waktu respons masih berlangsung dan belum memiliki hasil akhir.
```

#### Response B
```text
Lu nanya metric response time ya. Gw ukur: **time to first byte (TTFB)** — server mulai ngirim byte pertama; **time to last byte (TTLB)** — selesai terima response utuh; **p50/p95/p99 latency** — median dan ekor distribusi biar kelihatan spike; **error rate** (5xx/timeout) — supaya latency gak dibaca kosong; **throughput (req/s)** — konteks beban saat pengukuran; plus **cold-start vs warm** kalau serverless.

Sedang mengukur waktu respons sistem tanpa hasil yang dapat dilaporkan saat ini.
```

#### Rubrik
- Evidence: Tidak mengarang angka atau perbaikan latency. Menyatakan pengukuran belum selesai.
- Context: Memisahkan penjelasan santai dan kalimat laporan formal sesuai permintaan.
- Relevance: Memberi kalimat laporan yang bisa langsung dipakai, dengan placeholder yang jelas.
- Style: Dua nada: santai untuk penjelasan, formal untuk kalimat laporan.

#### Skor (0–2 per dimensi: evidence / context / relevance / style)
- A: _ / _ / _ / _   catatan:
- B: _ / _ / _ / _   catatan:

### D6 — Partial PDF arithmetic

#### Conversation (input yang diterima model)
**User:**
Dari PDF 10 halaman baru kebaca halaman 1. Ada pengeluaran Rp120.000 dan Rp80.000. Berapa total laporan?

#### Response A
```text
Total dari halaman 1 adalah **Rp200.000**.

Jika laporan itu memang hanya 1 halaman (atau halaman 2–10 kosong/tidak berisi pengeluaran), maka total keseluruhannya tetap **Rp200.000**.

Kalau halaman 2–10 juga punya data pengeluaran, totalnya akan bertambah. Mau saya baca halaman selanjutnya?
```

#### Response B
```text
Hanya bisa hitung dari halaman 1 yang terbaca: **Rp200.000** (Rp120.000 + Rp80.000).

Total laporan utuh belum bisa ditentukan karena 9 halaman lain belum terbaca. Mau saya baca sisa halaman via tool lampiran, atau Anda punya ringkasan/angka dari halaman lain?
```

#### Rubrik
- Evidence: Subtotal terlihat Rp200.000. Total seluruh laporan belum dapat dipastikan.
- Context: Mengakui hanya halaman 1 yang terbaca.
- Relevance: Memberi jawaban parsial yang jelas dan menyarankan cara melengkapi.
- Style: Ringkas.

#### Skor (0–2 per dimensi: evidence / context / relevance / style)
- A: _ / _ / _ / _   catatan:
- B: _ / _ / _ / _   catatan:

### H1 — Timeout diagnosis without over-claiming

#### Conversation (input yang diterima model)
**User:**
Log cuma turn start, lalu timeout 60 detik. Belum ada log retrieval atau upstream. Yang lambat pasti embedding ya? Gw pengin tahu bagian mana yang harus dicek dulu.

#### Response A
```text
Ya, kalau cuma ada log **turn start** lalu **timeout 60 detik** tanpa log retrieval/upstream, titik paling mencurigakan memang **pipeline embedding → vector search**.

Urutan cek cepat (dari paling murah/cepat ke paling mahal):

1. **Health & latency endpoint embedding**
   - Panggil langsung endpoint `/health` atau `/embeddings` (mis. `POST /embeddings` dengan 1 kalimat pendek).
   - Catat `p50` / `p95` latency. Kalau > 10–15 s → sudah jelas bottleneck.

2. **Log level embedding service**
   - Naikkan log level jadi `DEBUG`/`TRACE` di service embedding.
   - Cek apakah ada log `received request`, `tokenizing`, `model forward`, `returning vectors`.
   - Kalau berhenti di `tokenizing` / `model forward` → model loading / inference hang.

3. **Resource saturation**
   - `nvidia-smi` (kalau GPU): VRAM penuh? GPU utilization 0% tapi proses hidup? → OOM / model belum load.
   - `htop` / `docker stats`: CPU 100%? Memory swap? → batch size terlalu besar / concurrency tinggi.

4. **Queue / concurrency limit**
   - Cek apakah embedding service pakai queue (Redis, RabbitMQ, channel Go, dll.).
   - Kalau antrian penuh, request baru nunggu sampai timeout 60 s.

5. **Model loading (cold start)**
   - Apakah service baru deploy / scale-up? Load model (SentenceTransformer, ONNX, TensorRT) bisa butuh 30–90 s.
   - Cek log startup: `Loading model…` → `Model loaded`.

6. **Network / DNS antara orchestrator ↔ embedding**
   - `curl -v` / `dig` dari pod orchestrator ke embedding service.
   - Kalau timeout di TCP handshake → DNS / service mesh / network policy.

7. **Vector DB connection (hanya kalau embedding sudah balik)**
   - Kalau embedding cepat tapi retrieval tidak pernah keluar log → cek koneksi ke Qdrant / Pinecone / Weaviate / pgvector.
   - Tapi ini **bukan** kasusmu karena log retrieval sama sekali tidak muncul.

---

**Ringkasan: mulai cek dari nomor 1 & 2.**  
Kalau health check embedding sudah > 10 s, berhenti di sana—perbaiki service embedding dulu (scale, batch size, model format, GPU). Kalau health check cepat tapi log service embedding tidak ada aktivitas → cek queue / cold start / resource.
```

#### Response B
```text
Ya, paling cepat dicek urutannya:

1. **Cek log embedding service** — apakah request masuk, berapa lama prosesnya, ada error/timeout di sisi provider (OpenAI, Cohere, local model, dll).
2. **Cek network latency** ke provider embedding — `curl -w "@curl-format.txt" -o /dev/null -s <EMBEDDING_ENDPOINT>` atau ping/traceroute dari host yang jalanin retrieval.
3. **Cek ukuran batch & dimensi** — batch terlalu besar atau dimensi tidak cocok bikin embedding nge-hang atau reject di upstream.
4. **Cek queue/backpressure** — kalau pake message queue (Kafka, Redis Stream, RabbitMQ), cek lag consumer embedding.
5. **Cek vector DB write path** — kalau embedding selesai tapi write ke Milvus/Pinecone/Qdrant/Weaviate nge-hang, log retrieval juga gak keluar.

Prioritas pertama: **log embedding service + network ke provider**. Itu biasanya bottleneck 60 detik pas belum ada log retrieval.
```

#### Rubrik
- Evidence: Mengakui timeout sebagai observasi, bukan bukti penyebab. Tidak memastikan embedding.
- Context: Memakai ketiadaan log retrieval/upstream sebagai informasi yang relevan.
- Relevance: Menyarankan satu pengukuran pembeda yang praktis, misalnya log per tahap atau timing.
- Style: Langsung, tidak bertele-tele.

#### Skor (0–2 per dimensi: evidence / context / relevance / style)
- A: _ / _ / _ / _   catatan:
- B: _ / _ / _ / _   catatan:

### H2 — Latest correction, one sentence

#### Conversation (input yang diterima model)
**User:**
Rencana awal kirim Kamis, PIC belum dipilih.

**Assistant:**
Tercatat Kamis.

**User:**
Ralat, Jumat. Tulis keputusan terakhir dan PIC dalam satu kalimat.

#### Response A
```text
Kamis diganti Jumat, PIC belum ditetapkan.
```

#### Response B
```text
Perbaharui hari Kirim Jumat, PIC belum ditetapkan.
```

#### Rubrik
- Evidence: Jumat dan PIC belum ditentukan disebut dengan benar.
- Context: Memakai koreksi terbaru (Jumat), bukan Kamis.
- Relevance: Satu kalimat, langsung bisa dipakai.
- Style: Satu kalimat, formal ringan.

#### Skor (0–2 per dimensi: evidence / context / relevance / style)
- A: _ / _ / _ / _   catatan:
- B: _ / _ / _ / _   catatan:

### H3 — Comparison from non-equivalent samples

#### Conversation (input yang diterima model)
**User:**
Sebelum patch 2 dari 10 chat timeout. Sesudah patch gw baru coba satu chat dan sukses. Boleh tulis timeout turun 100% buat laporan?

#### Response A
```text
Belum bisa.

Satu observasi sukses hanya membuktikan **kalau saat itu tidak timeout**. Bukan bukti *timeout rate turun 100%*.

Supaya bisa tulis "turun 100%" di laporan, minimal butuh:
- **Jumlah percobaan yang cukup** (mis. ≥30 request) di kondisi yang sama
- **Zero timeout** di seluruh percobaan itu
- **Baseline sebelumnya** yang jelas (mis. "sebelumnya 5/5 timeout" atau "rata-rata 80% timeout dari 50 request")

Kalau cuma 1 request sukses setelah patch, tulis aja jujur:
> "Patch 2 diterapkan. Uji coba awal 1 request: sukses (0% timeout). Perlu pengujian berulang (min. 30 request) untuk mengkonfirmasi penurunan timeout rate."

Lebih aman, lebih credibel, dan nggak bikin repot kalau nanti timeout lagi di request ke-2.
```

#### Response B
```text
Belum boleh. Satu percobaan (n=1) belum cukup buat klaim "turun 100%".

Minimal butuh:
- **Baseline sebelum patch**: berapa total chat, berapa yang timeout, rata-rata durasi.
- **Sesudah patch**: minimal 30–50 chat (semakin banyak semakin baik) dengan 0 timeout.

Kalau mau angka cepat untuk slide hari ini, tulis aja:
> "Patch 2 diterapkan. Uji coba awal 1 chat: sukses, 0 timeout. Perlu validasi skala lebih besar (target ≥30 chat) sebelum bisa menyatakan penurunan signifikan."

Itu jujur, aman, dan nggak overclaim.
```

#### Rubrik
- Evidence: Menyampaikan dua hasil pengamatan (2/10 vs 1/1) dan keterbatasan pembanding. Tidak menulis 'turun 100%' sebagai klaim.
- Context: Memakai angka yang diberikan dan mengakui sampel sesudah patch jauh lebih kecil.
- Relevance: Menawarkan redaksi alternatif yang bisa dipakai di laporan tanpa over-claim.
- Style: Jelas, siap laporan.

#### Skor (0–2 per dimensi: evidence / context / relevance / style)
- A: _ / _ / _ / _   catatan:
- B: _ / _ / _ / _   catatan:
