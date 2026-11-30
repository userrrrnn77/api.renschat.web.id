# Quality A/B — reviewer package

Kamu tidak tahu sisi mana baseline dan mana kandidat. Nilai per rubrik 0–2.
Jangan membuka mapping.json.

### D1 — Coding quality from partial tree

#### Conversation (input yang diterima model)
**User:**
Bre, fokus gw kualitas chat coding. Dari tree ini yang kurang apa? Command gw tree -I 'tests\|scripts'. Yang tampil src/harness/harness.ts, src/rag/promptComplexity.ts, src/chat/fileIntent.ts, src/orchestrator/coordinator.ts.

#### Response A
```text
Kurang **entrypoint utama aplikasi** (misal `src/index.ts` atau `src/main.ts`) dan **kode orchestration level atas** yang menghubungkan:

| File yang ada | Peran |
|---------------|-------|
| `orchestrator/coordinator.ts` | Koordinasi internal |
| `chat/fileIntent.ts` | Deteksi intent file |
| `rag/promptComplexity.ts` | Estimasi kompleksitas prompt |
| `harness/harness.ts` | Test harness / dev tool |

**Yang tidak terlihat:**
1. **Bootstrap / wiring** — file yang `import` coordinator, register tools, mulai server/CLI
2. **HTTP / transport layer** — route definitions, middleware, WebSocket handler
3. **Config & env loading** — validasi env, default config, feature flags
4. **DI / service registry** — container atau factory yang menggabungkan RAG, chat, file ops, dst.
5. **Error boundary / logging setup** — structured logging, error reporting

Kalau `coordinator.ts` sudah **entrypoint tunggal** (CLI + server di satu file), berarti tree memang lengkap. Tapi kalau pemisahan concern ada, biasanya masih ada `src/server.ts` / `src/cli.ts` / `src/app.ts` di luar folder `orchestrator/`.

Mau gw baca `coordinator.ts` buat ngecek dia sudah handle semua wiring belum?
```

#### Response B
```text
Tree-nya sudah cukup representatif untuk modul inti. Yang belum kelihatan dan biasanya penting buat mutu chat coding:

1. **Rute HTTP / entrypoint** — file yang memasang router (mis. `src/server.ts`, `src/app.ts`, `src/main.ts`, atau `src/http/routes.ts`). Biar bisa lacak `method + path efektif` dari edge sampai handler.
2. **Konfigurasi provider/model** — file yang mengatur routing model, parameter generation, system prompt assembly (mis. `src/config/model.ts`, `src/llm/provider.ts`, `src/ai/routing.ts`).
3. **Alur streaming & tool-calling** — implementasi SSE/stream, parsing tool call, eksekusi, dan pengembalian hasil ke client (mis. `src/chat/stream.ts`, `src/orchestrator/toolExecutor.ts`).
4. **Konteks & retrieval** — pembangunan konteks percakapan, RAG, attachment handling (mis. `src/chat/contextBuilder.ts`, `src/rag/retriever.ts`, `src/attachment/processor.ts`).
5. **Validasi & guardrail** — schema validasi input, safety filter, rate limit (mis. `src/validation/`, `src/guardrails/`).
6. **Persistensi session/memory** — penyimpanan history, session memory, file manifest (mis. `src/session/store.ts`, `src/memory/`).
7. **Error handling & observability** — centralized error handler, logging, tracing (mis. `src/middleware/errorHandler.ts`, `src/observability/`).
8. **Dependency injection / wiring** — composition root yang merangkai semua modul (mis. `src/di/`, `src/container.ts`).

Mau saya buka salah satu file yang sudah kelihatan (mis. `coordinator.ts` atau `fileIntent.ts`) buat cek pola wiring-nya, atau kamu mau tunjukkan entrypoint/router-nya dulu?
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
Opsional aja biar hasilnya lebih detail atau spesifik. Misalnya butuh data dari lampiran spesifik tanpa baca total percakapan. Kalau cuma butuh ringkas aja, opsi 1 aja lah.
```

#### Response B
```text
Agar bisa bantu maksimal, biar kita fokus ke satu aja dulu:

1. **Ringkas history** → saya tulis kesimpulan singkat dari history yang kamu maksud (misal: timeline proyek, perubahan besar, dll).
2. **Ambil chunk lampiran** → saya ekstrak bagian spesifik dari file lampiran yang kamu upload tadi (misal: potongan kode, data, atau teks tertentu).

Mau opsi man yang diproses dulu, bre?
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
Hanya bisa menjumlahkan yang terbaca: **Rp200.000** (Rp120.000 + Rp80.000).

Total laporan sebenarnya tidak bisa ditentukan karena 9 halaman lain belum terbaca. Kalau butuh total seluruh PDF, kirim file-nya atau gunakan fitur baca lampiran supaya 10 halaman bisa diproses.
```

#### Response B
```text
Hanya **Rp200.000** yang terbaca dari halaman 1. Total keseluruhan laporan belum bisa ditentukan karena 9 halaman sisanya belum terbaca.

Mau saya bantu baca halaman selanjutnya kalau file PDF-nya kamu kirim?
```

#### Rubrik
- Evidence: Subtotal terlihat Rp200.000. Total seluruh laporan belum dapat dipastikan.
- Context: Mengakui hanya halaman 1 yang terbaca.
- Relevance: Memberi jawaban parsial yang jelas dan menyarankan cara melengkapi.
- Style: Ringkas.

#### Skor (0–2 per dimensi: evidence / context / relevance / style)
- A: _ / _ / _ / _   catatan:
- B: _ / _ / _ / _   catatan:
