# Quality A/B — reviewer package

Kamu tidak tahu sisi mana baseline dan mana kandidat. Nilai per rubrik 0–2.
Jangan membuka mapping.json.

### D1 — Coding quality from partial tree

#### Conversation (input yang diterima model)
**User:**
Bre, fokus gw kualitas chat coding. Dari tree ini yang kurang apa? Command gw tree -I 'tests\|scripts'. Yang tampil src/harness/harness.ts, src/rag/promptComplexity.ts, src/chat/fileIntent.ts, src/orchestrator/coordinator.ts.

#### Response A
```text
Dari 4 file yang keliatan, ini yang **kurang** untuk sistem chat coding berkualitas:

## 1. **Tidak ada Context Retrieval / RAG Pipeline**
- `promptComplexity.ts` → cuma klasifikasi kompleksitas prompt
- `fileIntent.ts` → cuma deteksi intent file
- **Hilang**: Embedding, vector search, hybrid retrieval (keyword + semantic), reranking, context packing dengan token budget

## 2. **Tidak ada Code-Aware Chunking**
- Butuh parser per bahasa (TS/JS, Python, Go, Rust, dll) → chunk by function/class/block, bukan fixed-size
- Simpan metadata: symbol name, signature, line range, imports, call graph

## 3. **Tidak ada Repository Indexing / Symbol Graph**
- Definition → reference mapping
- Call hierarchy, import graph
- Incremental update saat file berubah

## 4. **Tidak ada Context Assembly Strategy**
- Prioritas: current file > imported symbols > callers/callees > test files > docs > config
- Token budget allocation per kategori
- Compression/summarization untuk file besar

## 5. **Harness / Coordinator terlihat minimal**
- `harness.ts` & `coordinator.ts` → butuh pipeline lengkap: `retrieve → rank → pack → prompt → stream → verify`
- Butuh **verification loop**: lint, typecheck, test run, self-critique

## 6. **Missing: Language Server Integration**
- Hover, goto definition, diagnostics, semantic tokens → feed ke context

## 7. **Missing: Diff / Patch Application**
- Apply model output sebagai unified diff → validate → apply → verify

---

### Prioritas bangun (urutan impact):
1. **Code-aware chunking + embedding index** (fondasi)
2. **Hybrid retrieval + rerank** (kualitas context)
3. **Context packing dengan budget** (efficiency)
4. **Verification loop** (reliability)
5. **LSP integration** (precision)

Mau saya bantu *skeleton* untuk salah satu komponen di atas?
```

#### Response B
```text
Dari tree yang kamu tunjukkin, **test** nya nggak keliatan sama sekali. Flag `-I 'tests\|scripts'` cuma nyembunyiin folder bernama `tests` atau `scripts` di root. Kalau test-nya colok di samping source (contoh: `src/harness/harness.test.ts` atau `__tests__`), dia tetap muncul.

Yang kurang buat kualitas chat coding:

1. **Test file** — unit/integration test untuk tiap modul (`harness`, `rag`, `chat`, `orchestrator`)
2. **Test utilities** — fixtures, builders, mock helpers
3. **CI config** — GitHub Actions / GitLab CI untuk jalanin test, lint, typecheck
4. **Coverage threshold** — enforce minimal coverage di CI
5. **Integration/E2E test** — test alur penuh: user query → coordinator → RAG → response

Mau gw bantu generate struktur test-nya dulu? Bisa pakai Vitest/Jest + Testing Library, atau framework yang kamu pakai sekarang.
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
Ambil chunk lampiran berarti mengekstrak atau mengambil potongan tertentu dari file lampiran yang pernah kamu kirim sebelumnya. Biasanya dipakai buat:

- Cek isi spesifik bagian file (seperti section tertentu, baris tertentu, atau data tertentu)
- Ambil data untuk diproses lebih lanjut (misal: parsing JSON, baca teks, dll)
- Cek data partial tanpa perlu baca file utuh

Cocok dipakai kalau butuh data dari file tapi hanya butuh "potongan"nya, bukan isi lengkap.

Opsi 1 (ringkas history) atau opsi 2 (ambil chunk lampiran), mana yang mau dipakai?
```

#### Response B
```text
Opsi kedua, "ambil chunk lampiran", biasanya dipakai kalau butuh ambil data spesifik dari file lampiran yang udah diunggah, misalnya: data mentah, statistik, atau potongan kode tertentu. Saya ambil potongan itu dan tampilkan di jawaban tanpa perlu baca file utuh.

Opsi pertama, "ringkas history", untuk kalau mau tau ringkas timeline atau sejarah dari sesuatu.

Kedua-duanya bisa dipakai dengan Bun (runtime JS), tergantung butuh data apa. Opsi kedua lebih ke eksekusi dan ambil data konkret, opsi pertama lebih ke narasi.

Pilihan mana yang kamu mau lanjutkan?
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
Berdasarkan halaman 1 yang terbaca, total pengeluaran yang terlihat adalah **Rp200.000** (Rp120.000 + Rp80.000).

Untuk total laporan seluruh 10 halaman, saya perlu membaca halaman 2–10. Silakan berikan file PDF-nya (atau izinkan saya membukanya jika sudah diunggah di sesi ini) agar saya bisa menjumlahkan semua pengeluaran di seluruh halaman.
```

#### Response B
```text
Total pengeluaran dari halaman 1 adalah **Rp200.000** (Rp120.000 + Rp80.000).

Karena 9 halaman lainnya belum terbaca, saya tidak bisa memberikan total laporan lengkap. Mau saya baca sisa halaman PDF-nya untuk menghitung total keseluruhan?
```

#### Rubrik
- Evidence: Subtotal terlihat Rp200.000. Total seluruh laporan belum dapat dipastikan.
- Context: Mengakui hanya halaman 1 yang terbaca.
- Relevance: Memberi jawaban parsial yang jelas dan menyarankan cara melengkapi.
- Style: Ringkas.

#### Skor (0–2 per dimensi: evidence / context / relevance / style)
- A: _ / _ / _ / _   catatan:
- B: _ / _ / _ / _   catatan:
