# Kontrak Generative UI — Backend ↔ Frontend

Dokumen ini adalah kontrak antara backend RensChat dan harness frontend. Isi hanya fakta kontrak: bentuk data, urutan event, dan perilaku error. Contoh stream diambil apa adanya dari rekaman `scripts/recordSse.ts`.

## 1. Endpoint streaming

`POST /api/sessions/:id/messages`

Body:

```json
{
  "text": string,
  "attachmentIds"?: string[],
  "generation"?: {
    "mode": "auto" | "image" | "video",
    "imageModel"?: "flux2-klein" | "flux3-klein",
    "video"?: { "aspect": "16:9" | "9:16", "engine": "auto" | "cosmos" | "python" }
  }
}
```

Header respons:

```
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no
```

Server mengirim komentar SSE `: ping` setiap ~15 detik agar koneksi tidak diputus proxy. Klien harus mengabaikan baris yang diawali `:`.

## 2. Block schema

Satu pesan assistant berisi array `Block`. Urutan array = urutan tampil. Setiap blok adalah salah satu dari diskriminan `type` di bawah.

```ts
import { z } from "zod";

const Cell = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const TextBlock = z.object({
  type: z.literal("text"),
  markdown: z.string(),
});

export const CodeBlock = z.object({
  type: z.literal("code"),
  language: z.string().default("text"),
  filename: z.string().optional(),
  content: z.string(),
});

export const FileBlock = z.object({
  type: z.literal("file"),
  fileId: z.string(),
  name: z.string(),
  mime: z.string(),
  size: z.number(),
  version: z.number().default(1),
  preview: z.enum(["code", "text", "image", "pdf", "none"]),
  note: z.string().optional(),
});

export const ImageBlock = z.object({
  type: z.literal("image"),
  fileId: z.string(),
  alt: z.string().optional(),
  /** Field media generated (§14.2): diisi oleh generate_image, upload tidak. */
  expiresAt: z.string().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});

export const VideoBlock = z.object({
  type: z.literal("video"),
  fileId: z.string(),
  engine: z.enum(["cosmos", "python"]),
  aspect: z.enum(["16:9", "9:16"]),
  durationSec: z.number().positive().optional(),
  /** ISO timestamp kedaluwarsa media generated (24 jam). */
  expiresAt: z.string().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});

export const TableBlock = z.object({
  type: z.literal("table"),
  title: z.string().optional(),
  columns: z
    .array(
      z.object({
        key: z.string(),
        label: z.string(),
        align: z.enum(["left", "right", "center"]).optional(),
      }),
    )
    .min(1)
    .max(20),
  rows: z.array(z.record(z.string(), Cell)).max(200),
});

export const ChartBlock = z.object({
  type: z.literal("chart"),
  kind: z.enum(["bar", "line", "area", "pie", "scatter"]),
  title: z.string().optional(),
  xKey: z.string(),
  series: z
    .array(z.object({ key: z.string(), label: z.string().optional() }))
    .min(1)
    .max(8),
  data: z.array(z.record(z.string(), Cell)).max(500),
});

export const CardBlock = z.object({
  type: z.literal("card"),
  title: z.string(),
  subtitle: z.string().optional(),
  markdown: z.string().optional(),
  tone: z
    .enum(["neutral", "info", "success", "warning", "danger"])
    .default("neutral"),
  actions: z
    .array(z.object({ label: z.string(), prompt: z.string() }))
    .max(4)
    .optional(),
});

export const ChoicesBlock = z.object({
  type: z.literal("choices"),
  questionId: z.string().optional(),
  question: z.string(),
  multi: z.boolean().default(false),
  options: z
    .array(z.object({ label: z.string(), value: z.string().optional() }))
    .min(2)
    .max(6),
  answer: z.array(z.string()).optional(),
});

export const Block = z.discriminatedUnion("type", [
  TextBlock,
  CodeBlock,
  FileBlock,
  ImageBlock,
  VideoBlock,
  TableBlock,
  ChartBlock,
  CardBlock,
  ChoicesBlock,
]);

export type Block = z.infer<typeof Block>;
```

Field opsional (`filename`, `title`, `note`, `alt`, `align`, `actions`) bisa tidak muncul. Field dengan `.default()` di schema (`language` pada `code`, `version` pada `file`, `tone` pada `card`, `multi` pada `choices`) **selalu** dikirim backend dengan nilai terisi, jadi klien tidak perlu menerapkan default sendiri.

## 3. Event SSE

Setiap event berformat:

```
event: <nama>
data: <JSON>

```

Dua newline mengakhiri event. Nama event dan bentuk `data`:

### 3.1 `message.start`

```json
{ "messageId": string, "userMessageId": string, "sessionId": string }
```

Selalu event pertama setelah respons 200. `messageId` dipakai untuk `message.end` dan korelasi; `userMessageId` menunjuk pesan user yang memicu turn; `sessionId` adalah sesi aktif.

### 3.2 `block.start`

```json
{ "index": number, "block": Block }
```

Memulai blok ke-`index`. Untuk `text` dan `code`, `block` adalah block valid dengan `markdown`/`content` berisi string kosong (`""`), siap menerima delta. Untuk semua tipe lain (file, image, table, chart, card, choices), `block` sudah utuh — lihat §5 (block atomik).

### 3.3 `block.delta`

```json
{ "index": number, "delta": string }
```

Hanya dikirim untuk `text` dan `code`. `delta` adalah potongan string yang ditambahkan ke `markdown`/`content` blok ke-`index`. Klien wajib meng-append, bukan replace.

### 3.4 `block.end`

```json
{ "index": number, "block": Block }
```

Blok ke-`index` selesai. `block` adalah versi final yang sudah tervalidasi zod. Klien dianjurkan memakai `block` dari event ini sebagai sumber kebenaran akhir.

### 3.5 `tool.start`

```json
{ "callId": string, "name": string }
```

Model akan memanggil tool `name`. Dikirim sebelum `block.start` blok yang dihasilkan tool tersebut (jika ada). `callId` dipakai untuk mencocokkan `tool.end`.

### 3.6 `tool.end`

```json
{ "callId": string, "ok": boolean, "summary": string }
```

Tool selesai. `summary` adalah ringkasan singkat (bisa berupa pesan error jika `ok: false`). Untuk blok atomik yang dihasilkan tool, urutan SSE yang berlaku adalah `tool.start` → `block.start` → `block.end` → `tool.end`. Jangan menulis urutan linear `block.start` → `block.end` lalu `tool.start`/`tool.end`.

### 3.7 `media.progress`

```json
{ "jobId": string, "engine": "flux2" | "flux3" | "cosmos" | "python", "kind": "image" | "video", "status": "queued" | "running" | "succeeded" | "failed" | "cancelled", "message"?: string }
```

Dikirim oleh tool media selama menunggu job berjalan (image flux3 / video cosmos / video python). Berfungsi sebagai heartbeat agar koneksi SSE tidak idle-timeout — tool mengirim `status: "running"` ulang setiap ≤15 detik (implementasi: 10 detik). **Bukan block**: tidak punya `index`, tidak masuk array `blocks[]` pesan, tidak masuk history reload. Klien menampilkan indikator progres pada pesan yang sedang streaming.

`status` mengikuti lifecycle GenerationJob: `queued` → `running` (bisa berulang) → `succeeded` | `failed` | `cancelled`. `message` opsional (bahasa Indonesia, mis. `"Masih membuat video..."`) untuk tooltip atau teks indikator. Klien tidak perlu re-render blok berdasarkan event ini.

`jobId` bisa kosong (`""`) untuk event `queued` pertama sebelum GenerationJob tercipta; setelah job dibuat semua event memuat `jobId` yang valid. Bila FE butuh state akhir saat reload, gunakan `GET /api/jobs/:id` (§9).

### 3.8 `title`

```json
{ "sessionId": string, "title": string }
```

Dikirim sekali di giliran pertama (saat judul sesi dibuat otomatis). Bisa muncul kapan saja sebelum `message.end`. Klien dianjurkan men-update header sesi tanpa menunggu `message.end`.

### 3.9 `message.end`

```json
{
  "messageId": string,
  "status": "done" | "aborted" | "error",
  "usage": Usage | null,
  "truncated"?: true,
  "limitReason"?: string,
  "webSources"?: Array<WebSource>
}
```

Event penutup. Dikirim tepat sekali per turn. `status`:

- `done` — giliran selesai normal.
- `aborted` — klien memutus koneksi di tengah stream; backend membatalkan permintaan ke model dan menyimpan status.
- `error` — error terjadi setelah streaming dimulai (mis. timeout upstream). Detail error dikirim lewat event `error` sebelum `message.end`.

`usage` adalah objek `{ prompt_tokens?, completion_tokens?, total_tokens? }` dari upstream, atau `null` bila tidak tersedia.

### 3.10 `error`

```json
{ "code": string, "message": string }
```

Dikirim sebelum `message.end` bila ada error setelah streaming dimulai. `code` yang umum: `STREAM_ERROR` (error dari upstream), atau `code` dari `AppError` (`BAD_REQUEST`, `NOT_FOUND`, dll.) bila error terjadi di server. Kode media yang bisa muncul di sini: lihat §9.2.

### 3.11 `status`

```json
{ "phase": string }
```

Status fase turn yang dikirim ad-hoc, di luar transisi internal coordinator. Backend saat ini mengirim `phase: "checking_safety"` sebelum menunggu classifier keamanan (termasuk setelah klarifikasi selesai). `checking_safety` **bukan** fase di enum `Phase` coordinator; event `status` tidak membuat transisi phase internal. Fase internal tetap digantikan oleh transisi berikutnya pada jalur aman, atau oleh blok outcome safety + `message.end` pada jalur refusal/error/timeout/abort. Klien harus memperlakukan `phase` sebagai string (jangan mengasumsikan enum tertutup) dan **tidak** menutup stream saat menerima event ini.

### 3.12 `clarification.needed`

```json
{
  "questionId": string,
  "question": string,
  "multi": boolean,
  "options": Array<{ "label": string, "value"?: string }>,
  "timeoutMs": number
}
```

Dikirim saat coordinator masuk `CLARIFYING` dan menunggu jawaban user. `timeoutMs` adalah batas waktu klarifikasi.

### 3.13 `clarification.resolved`

```json
{ "questionId": string, "answer": string[] }
```

Dikirim setelah klarifikasi terjawab (`resolvePending` mengembalikan `ok`). `answer` adalah array nilai opsi yang dipilih. Field tambahan di luar `questionId` dan `answer` bukan bagian kontrak; klien wajib mengabaikannya.

### 3.14 `webSources`

```json
{ "webSources": Array<WebSource> }
```

Sumber web yang dipakai turn. Array ini identik dengan `message.end.webSources` (bila tidak kosong): `sendEnd` di `messagesController.ts` meneruskan `RunTurnResult["webSources"]` ke kedua tempat. Bentuk elemen `WebSource` mengikuti definisi tipe pada `RunTurnResult` di backend; tidak dijabarkan di sini karena definisi tipenya tidak tersedia pada konteks yang di-present.

### 3.15 `research.progress`

```json
{
  "type": "research.progress",
  "runId": string,
  "sessionId": string,
  "taskTitle": string,
  "locale": "id" | "en",
  "revision": number,
  "sequence": number,
  "state": "running" | "done" | "failed" | "skipped" | "cancelled",
  "currentLabel": string | null,
  "steps": Array<{
    "stepId": string,
    "revision": number,
    "index": number,
    "label": string,
    "state": "pending" | "running" | "done" | "failed" | "skipped",
    "parentStepId"?: string
  }>,
  "timestamp": string
}
```

Progres riset/DeepResearch. `steps` berisi langkah berurutan; `currentLabel` boleh `null`.

### 3.16 `sources`

```json
{ "sources": Array<Source> }
```

Sumber retrieval yang dikirim dari cache/hasil retrieval, mis. jalur cache-hit coordinator: `sseSend("sources", { sources: cached.sources })`. Bentuk elemen `Source` mengikuti tipe sumber retrieval yang disimpan pada hasil turn; tidak dijabarkan di sini karena definisi tipenya tidak tersedia pada konteks yang di-present.

### 3.17 `thinking.delta` (legacy)

```json
{ "delta": string }
```

Potongan teks thinking. Kanal narasi kanonik saat ini adalah
`activity.upsert` (§3.19) dengan `kind: "thinking"`, `state`,
`publicText`, `revision`, dan `durationMs`. `thinking.delta` hanya
dipertahankan sebagai kanal legacy untuk klien yang belum beralih.
Implementasi referensi menandai pesan dengan `activitySource: "server"`
setelah menerima `activity.upsert` dan mengabaikan `thinking.delta`
berikutnya untuk pesan tersebut (lihat `src/store/chatStore.ts`
`handleEvent`). Payload `{"delta":"..."}` yang hanya berisi literal
`"..."` menandakan server belum meneruskan isi reasoning yang benar
dan bukan bagian kontrak yang diharapkan.

### 3.18 `thinking.end` (legacy)

```json
{ "durationMs": number }
```

Menandai selesainya thinking. `durationMs` adalah durasi thinking yang
baru selesai; nilai `0` dapat muncul bila server memakai
`activity.upsert` sebagai kanal utama dan `thinking.end` hanya dikirim
sebagai penutup pasangan legacy. Sumber kebenaran durasi adalah
`activity.upsert` dengan state terminal (`done`/`failed`/`stopped`) yang
memuat `durationMs` (per entri) atau `totalDurationMs` (snapshot
terminal). Klien yang hanya memakai `activity.upsert` tidak perlu
menunggu `thinking.end`.

## 4. Urutan `index`

`index` monoton naik di dalam satu turn, dimulai dari `0`. Urutan `index` = urutan tampil di UI. Tidak ada gap.

### 4.1 Invariant urutan event

- `message.end` dikirim tepat sekali per turn.
- `tool.start` dan `tool.end` selalu berpasangan: setiap `tool.start` dengan `callId` yang sama diikuti tepat satu `tool.end`, dan tidak ada `tool.end` tanpa `tool.start`.
- `block.start` dan `block.end` selalu berpasangan: setiap `block.start` untuk `index` tertentu diikuti tepat satu `block.end` untuk `index` yang sama. `block.delta` hanya boleh muncul di antara pasangan tersebut dan hanya untuk `text`/`code`.

### 3.19 `activity.upsert` (termasuk progres publik)

Satu entri aktivitas per langkah. Server menentukan `id`, `order`,
`beforeIndex`, `kind`, `state`, dan waktu. `toolName?` diisi untuk
`kind: "tool"`. `durationMs?` diisi saat state menjadi terminal
(`done`/`failed`/`stopped`). `publicText?` + `revision?` diisi bila
model mempublikasikan kalimat progres (lewat record `RS_PROGRESS` di
awal baris); server memvalidasi lalu memanggil
`TurnActivityAccumulator.setNarration(text, publicStarted)`.
`totalDurationMs?` hanya diisi pada snapshot terminal.

Enum: `kind ∈ {"thinking","tool","drafting"}`,
`state ∈ {"running","done","failed","stopped"}`.

```json
{
  "id": "drafting:0",
  "order": 0,
  "beforeIndex": 0,
  "kind": "drafting",
  "state": "running",
  "publicText": "Mengecek prefix aplikasi di src/app.ts.",
  "revision": 0
}
```

Contoh tool selesai:

```json
{
  "id": "tool:call-ea1a77de-0937-416b-940e-a9419e6463fd",
  "order": 1,
  "beforeIndex": 0,
  "kind": "tool",
  "toolName": "render_table",
  "state": "done",
  "durationMs": 1240
}
```

## 5. Block atomik

Block tipe `file`, `image`, `video`, `table`, `chart`, `card`, `choices` dikirim **atomik**:

```
block.start  → block.end   (tanpa block.delta di antaranya)
```

Isi `block` di kedua event **identik**. Klien boleh menampilkan blok setelah `block.end` dan mengabaikan `block.start` untuk tipe ini, atau langsung menampilkan di `block.start`. Disarankan: render di `block.start` agar tampil secepat mungkin, lalu verifikasi ulang di `block.end` (kalau ada perbedaan, `block.end` menang).

`choices` mengakhiri giliran: setelah `block.end` `choices`, model tidak menerima respons lagi di giliran itu. Klik user pada opsi menjadi pesan user berikutnya (`POST messages` baru).

## 6. Error dan abort

### 6.1 Abort oleh klien

Klien memutus koneksi (`res.close` / `req.close` di server). Backend:

- Membatalkan fetch upstream via `AbortController`.
- Menyimpan pesan assistant yang sudah diemisi dengan `status: "aborted"` di database.
- Tidak mengirim `message.end` (koneksi sudah tertutup).

Klien tidak akan menerima `message.end` untuk abort. Bila UI butuh tahu status, klien harus query `GET /api/sessions/:id` setelah reconnect.

### 6.2 Error upstream sebelum token pertama

Retry otomatis (2x dengan exponential backoff) di sisi backend. Klien tidak melihat error ini.

### 6.3 Error upstream setelah streaming mulai

Backend mengirim `error` lalu `message.end` dengan `status: "error"`. Blok yang sudah diemisi tetap disimpan.

### 6.4 Batas iterasi agent

Bila loop agent mencapai `MAX_TOOL_ITERATIONS` (default 8) tanpa selesai natural, backend menambahkan satu text block penutup jujur (mis. "_Aku mencapai batas langkah, ini hasil sejauh ini._") sebelum `message.end` dengan `status: "done"`.

### 6.5 Safety gate

`SAFETY_ENABLED=true` menjalankan pemeriksaan keamanan sebelum model
utama. Empat outcome, masing-masing dengan bentuk SSE sendiri:

1. `SAFE` / `SAFETY_DISABLED` — turn lanjut normal, tidak ada event
   khusus. Klien tidak perlu membedakan.
2. `UNSAFE` — satu `text` block penolakan ("Maaf, aku tidak bisa
   membantu…"), lalu `message.end` dengan `status: "done"`. Tidak ada
   event `error`. Model utama tidak dipanggil.
3. `SAFETY_TIMEOUT` / `SAFETY_AMBIGUOUS` / `SAFETY_ERROR` — satu
   `text` block penjelasan singkat ("Verifikasi keamanan sementara tidak
   dapat diselesaikan…"), event `error` dengan `code` = reason code,
   lalu `message.end` dengan `status: "error"`. Retryable di klien.
   Model utama tidak dipanggil. Tidak menyebut konten user melanggar
   kebijakan.
4. `SAFETY_INPUT_TOO_LONG` — satu `text` block penjelasan batas input,
   event `error` dengan `code: "SAFETY_INPUT_TOO_LONG"`, lalu
   `message.end` dengan `status: "error"`. Retryable dengan input yang
   lebih kecil.

Detail internal classifier (model, timeout, retry upstream, budget
token) bukan bagian kontrak publik. `message.start` tetap dikirim
sebagai event pertama SSE, sebelum pemeriksaan keamanan selesai, agar
klien bisa menampilkan indikator stream segera.

## 7. Reload sesi

`GET /api/sessions/:id` mengembalikan `messages[]` dengan `blocks[]` yang sama persis dengan blok yang diemisi saat streaming. Reload tampil identik dengan saat streaming berlangsung.

Pesan dengan `status: "aborted"` atau `"error"` tetap ditampilkan; klien bisa menampilkan indikator sesuai `status`.

## 8. Contoh stream nyata

Berikut adalah rekaman SSE apa adanya dari `scripts/recordSse.ts` terhadap backend lokal. Format: blok kode di bawah memuat byte yang dikirim server, tanpa diedit.

### 8.1 Teks + kode (`docs/samples/text-code.sse`)

Prompt: _"Tulis fungsi TypeScript sederhana bernama add(a: number, b: number) yang mengembalikan penjumlahan, lalu jelaskan singkat apa fungsinya."_

Alur: `message.start` → `block.start code` → beberapa `block.delta` → `block.end code` → `block.start text` → beberapa `block.delta` → `block.end text` → `message.end` (`status: "done"`).

```
event: message.start
data: {"messageId":"6af5d0214636510c41dff405","sessionId":"6af5d0214636510c41dff403"}

event: block.start
data: {"index":0,"block":{"type":"code","language":"ts","content":""}}

event: block.delta
data: {"index":0,"delta":"function add(a: number"}

event: block.delta
data: {"index":0,"delta":", b: number): number"}

event: block.delta
data: {"index":0,"delta":" {\n  return a + b"}

event: block.delta
data: {"index":0,"delta":";\n}"}

event: block.end
data: {"index":0,"block":{"type":"code","language":"ts","content":"function add(a: number, b: number): number {\n  return a + b;\n}"}}

event: block.start
data: {"index":1,"block":{"type":"text","markdown":""}}

event: block.delta
data: {"index":1,"delta":"\n**Pen"}

event: block.delta
data: {"index":1,"delta":"jelasan:**  \nF"}

event: block.delta
data: {"index":1,"delta":"ungsi `add` menerima"}

event: block.delta
data: {"index":1,"delta":" dua parameter bert"}

event: block.delta
data: {"index":1,"delta":"ipe `number` (`a"}

event: block.delta
data: {"index":1,"delta":"` dan `b`), menj"}

event: block.delta
data: {"index":1,"delta":"umlahk"}

event: block.delta
data: {"index":1,"delta":"annya dengan operator `+`,"}

event: block.delta
data: {"index":1,"delta":" lalu mengembalikan hasil"}

event: block.delta
data: {"index":1,"delta":" pen"}

event: block.delta
data: {"index":1,"delta":"jumlahan tersebut"}

event: block.delta
data: {"index":1,"delta":" ("}

event: block.delta
data: {"index":1,"delta":"bert"}

event: block.delta
data: {"index":1,"delta":"ipe `number"}

event: block.delta
data: {"index":1,"delta":"` pula"}

event: block.delta
data: {"index":1,"delta":"). Contoh pem"}

event: block.delta
data: {"index":1,"delta":"aka"}

event: block.delta
data: {"index":1,"delta":"ian: `add(3"}

event: block.delta
data: {"index":1,"delta":", 5)` meng"}

event: block.delta
data: {"index":1,"delta":"embalikan `8"}

event: block.delta
data: {"index":1,"delta":"`."}

event: block.end
data: {"index":1,"block":{"type":"text","markdown":"\n**Penjelasan:**  \nFungsi `add` menerima dua parameter bertipe `number` (`a` dan `b`), menjumlahkannya dengan operator `+`, lalu mengembalikan hasil penjumlahan tersebut (bertipe `number` pula). Contoh pemakaian: `add(3, 5)` mengembalikan `8`."}}

event: message.end
data: {"messageId":"6af5d0214636510c41dff405","status":"done","usage":null}
```

Catatan: blok `code` muncul lebih dulu karena model menulis fence kode sebelum narasi. Urutan blok di UI = urutan emisi, bukan urutan logis "penjelasan dulu lalu kode".

### 8.2 Tool UI: `render_table` (`docs/samples/table.sse`)

Prompt: _"Buatkan tabel perbandingan 3 framework JavaScript populer (React, Vue, Angular) beserta tahun rilis dan bahasa utamanya."_

Alur: `message.start` → `tool.start render_table` → `block.start table` → `block.end table` (atomik) → `tool.end ok` → `block.start text` → `block.delta` → `block.end text` → `message.end` (`status: "done"`). Perhatikan `: ping` di antara `message.start` dan `tool.start` — klien harus mengabaikannya.

```
event: message.start
data: {"messageId":"6af5d0254636510c41dff408","sessionId":"6af5d0214636510c41dff403"}

: ping

event: tool.start
data: {"callId":"call-ea1a77de-0937-416b-940e-a9419e6463fd","name":"render_table"}

event: block.start
data: {"index":0,"block":{"type":"table","title":"Perbandingan 3 Framework JavaScript Populer","columns":[{"key":"framework","label":"Framework","align":"left"},{"key":"tahunRilis","label":"Tahun Rilis","align":"center"},{"key":"bahasaUtama","label":"Bahasa Utama","align":"left"}],"rows":[{"framework":"React","tahunRilis":2013,"bahasaUtama":"JavaScript (JSX) / TypeScript"},{"framework":"Vue","tahunRilis":2014,"bahasaUtama":"JavaScript / TypeScript"},{"framework":"Angular","tahunRilis":2016,"bahasaUtama":"TypeScript"}]}}

event: block.end
data: {"index":0,"block":{"type":"table","title":"Perbandingan 3 Framework JavaScript Populer","columns":[{"key":"framework","label":"Framework","align":"left"},{"key":"tahunRilis","label":"Tahun Rilis","align":"center"},{"key":"bahasaUtama","label":"Bahasa Utama","align":"left"}],"rows":[{"framework":"React","tahunRilis":2013,"bahasaUtama":"JavaScript (JSX) / TypeScript"},{"framework":"Vue","tahunRilis":2014,"bahasaUtama":"JavaScript / TypeScript"},{"framework":"Angular","tahunRilis":2016,"bahasaUtama":"TypeScript"}]}}

event: tool.end
data: {"callId":"call-ea1a77de-0937-416b-940e-a9419e6463fd","ok":true,"summary":"render_table ok"}

event: block.start
data: {"index":1,"block":{"type":"text","markdown":""}}

event: block.delta
data: {"index":1,"delta":"Tabel perbandingan"}

event: block.delta
data: {"index":1,"delta":" ketiga"}

event: block.delta
data: {"index":1,"delta":" framework tersebut"}

event: block.delta
data: {"index":1,"delta":" sudah dit"}

event: block.delta
data: {"index":1,"delta":"ampilkan di atas."}

event: block.end
data: {"index":1,"block":{"type":"text","markdown":"Tabel perbandingan ketiga framework tersebut sudah ditampilkan di atas."}}

event: message.end
data: {"messageId":"6af5d0254636510c41dff408","status":"done","usage":null}
```

### 8.3 Tool file: `create_file` (`docs/samples/file.sse`)

Prompt: _"Buatkan file README.md sederhana untuk project hello-world TypeScript, lalu tampilkan sebagai file."_

Alur: `message.start` → `tool.start create_file` → `block.start file` → `block.end file` (atomik) → `tool.end ok` → `block.start text` → `block.delta` → `block.end text` → `message.end` (`status: "done"`). `preview: "text"` untuk `.md`.

```
event: message.start
data: {"messageId":"6af5d03d4636510c41dff40b","sessionId":"6af5d0214636510c41dff403"}

event: tool.start
data: {"callId":"call-2a3ca4c9-6d4b-4d29-9082-432f920f6efe","name":"create_file"}

event: block.start
data: {"index":0,"block":{"type":"file","fileId":"6af5d0434636510c41dff40c","name":"README.md","mime":"text/markdown","size":768,"version":1,"preview":"text"}}

event: block.end
data: {"index":0,"block":{"type":"file","fileId":"6af5d0434636510c41dff40c","name":"README.md","mime":"text/markdown","size":768,"version":1,"preview":"text"}}

event: tool.end
data: {"callId":"call-2a3ca4c9-6d4b-4d29-9082-432f920f6efe","ok":true,"summary":"create_file ok"}

event: block.start
data: {"index":1,"block":{"type":"text","markdown":""}}

event: block.delta
data: {"index":1,"delta":"File **"}

event: block.delta
data: {"index":1,"delta":"README.md** telah dibuat dan"}

event: block.delta
data: {"index":1,"delta":" ditampilkan di atas. Is"}

event: block.delta
data: {"index":1,"delta":"inya berisi desk"}

event: block.delta
data: {"index":1,"delta":"ripsi proyek,"}

event: block.delta
data: {"index":1,"delta":" prasyarat,"}

event: block.delta
data: {"index":1,"delta":" cara instalasi &"}

event: block.delta
data: {"index":1,"delta":" menjalankan, struktur folder"}

event: block.delta
data: {"index":1,"delta":", script npm"}

event: block.delta
data: {"index":1,"delta":" yang"}

event: block.delta
data: {"index":1,"delta":" tersedia, dan lisensi"}

event: block.delta
data: {"index":1,"delta":" MIT."}

event: block.end
data: {"index":1,"block":{"type":"text","markdown":"File **README.md** telah dibuat dan ditampilkan di atas. Isinya berisi deskripsi proyek, prasyarat, cara instalasi & menjalankan, struktur folder, script npm yang tersedia, dan lisensi MIT."}}

event: message.end
data: {"messageId":"6af5d03d4636510c41dff40b","status":"done","usage":null}
```

## 9. Referensi endpoint lain

Hanya untuk konteks harness; bukan bagian streaming:

- `POST /api/files/presign` → presigned PUT URL, `fileId`
- `POST /api/files/:id/complete` → memicu ingestion, status `processing`
- `GET /api/files/:id` → metadata + `status` (`pending | processing | ready | failed`) + `indexStatus` (`disabled | pending | indexing | ready | failed | null`)
- `GET /api/files/:id/download` → stream file, butuh login
- `GET /api/files/:id/content` → preview teks (≤ 200 KB)
- `GET /api/sessions/:id` → sesi + pesan + `blocks`

### 9.1 `status` vs `indexStatus`

- `status` merepresentasikan lifecycle ekstraksi:
  - `pending` (belum upload), `processing` (ekstraksi berjalan), `ready` (ekstraksi selesai, bisa dibaca), `failed`.
- `indexStatus` merepresentasikan lifecycle embedding (terpisah):
  - `disabled` (`EMBEDDING_ENABLED=false`), `pending` (menunggu), `indexing` (berjalan), `ready` (selesai), `failed` (gagal), `null` (dokumen lama tanpa field).
- File dengan `status: "ready"` **sudah dapat** dibaca / di-text-search, meskipun `indexStatus` masih `pending`/`indexing`.
- File dengan `indexStatus: "failed"` tetap dapat dibaca & ditemukan via `search_attachment` mode `text`; hanya jalur semantic yang terpengaruh.

### 9.2 Kode error media & web scrape (muncul di event error / tool.end / HTTP)

| Kode | HTTP | Arti |
|---|---|---|
| `INVALID_PARAMS` | 400 | Parameter salah (termasuk `generation` tak dikenal) |
| `ENTITLEMENT_REQUIRED` | 403 | Model terkunci (butuh donasi) |
| `INSUFFICIENT_CREDITS` | 402 | Kredit habis |
| `RATE_LIMITED` | 429 | Limit harian / provider |
| `GENERATION_BUSY` | 409 | Sudah ada job generate aktif |
| `ASSET_EXPIRED` | 410 | Media sudah dihapus (24 jam) |
| `PROVIDER_REFUSED` | 422 | Ditolak safety/validasi provider |
| `PROVIDER_ERROR` | 502 | Provider error / response tak dikenali |
| `JOB_TIMEOUT` | 504 | Melewati batas waktu |
| `MEDIA_DISABLED` | 503 | Kill switch aktif / budget harian habis |
| `TOOL_NOT_ALLOWED` | – | Hasil tool (bukan HTTP) bila tool media di luar allowlist turn |
| `CONTENT_BLOCKED` | – | Web scrape ditolak karena terindikasi judi/finansial terlarang |
| `SSRF_BLOCKED` | – | Web scrape ditolak karena URL mengarah ke IP privat/internal |
| `FETCH_FAILED` | – | Gagal mengambil konten web (timeout/DNS/size limit) |
| `UNSUPPORTED_CONTENT_TYPE` | – | Tipe konten bukan HTML/teks/JSON |

## 10. Kontrak tool media (model-internal)

Tool media dipanggil oleh model lewat mekanisme tool-calling; klien tidak memanggilnya langsung. Kontrak args dan hasil di bawah ini didokumentasikan agar harness bisa memverifikasi output tool media. Semua tool media hanya diekspos saat server mengizinkannya pada turn ini (`plan.allowedMediaTools`). Tool call di luar allowlist ditolak dengan `errorResult("TOOL_NOT_ALLOWED")` tanpa dieksekusi (§8.5), termasuk yang dicoba lewat prompt-injection.

Model argumen **tidak** menentukan model/engine/kredit; semua diputus server per request.

### 10.1 `generate_image`

Args:

```json
{ "prompt": string (1..2000), "aspect_ratio"?: "1:1" | "16:9" | "9:16" }
```

Model (flux2/flux3) dari `plan.imageModel`. Non-donatur yang memilih flux3 eksplisit ditolak `ENTITLEMENT_REQUIRED`; kredit habis → `INSUFFICIENT_CREDITS`. Tidak ada pilihan → `flux2` (mode auto tidak pernah `flux3` diam-diam). Hasil sukses (≤2 KB):

```json
{
  "ok": true,
  "fileId": "<ObjectId>",
  "kind": "image",
  "model": "flux2-klein" | "flux3-klein",
  "aspect": "1:1" | "16:9" | "9:16",
  "width": number,
  "height": number,
  "expiresAt": "<ISO 8601>"
}
```

Blok `ImageBlock` di-emit ke FE setelah media tersimpan di R2 + FileDoc. Emit SSE: `tool.start` → `block.start/end image` → `tool.end` → `block.start/end text` (opsional, narasi model).

### 10.2 `generate_video_cosmos`

Args:

```json
{ "prompt": string (1..1500), "aspect_ratio"?: "16:9" | "9:16" }
```

Hanya diekspos saat `plan.videoEngine === "cosmos"` (donatur dengan kredit video). Hasil sukses (≤2 KB):

```json
{
  "ok": true,
  "fileId": "<ObjectId>",
  "jobId": "<ObjectId>",
  "kind": "video",
  "engine": "cosmos",
  "aspect": "16:9" | "9:16",
  "durationSec": number,
  "expiresAt": "<ISO 8601>"
}
```

Selama menunggu, tool emit `media.progress` (`queued` → `running` heartbeat tiap 10 dtk → `succeeded`/`failed`/`cancelled`). Setelah sukses, blok `VideoBlock` di-emit ke FE. Kredit dikonsumsi atomik saat job dibuat; semua error setelah konsumsi (provider 422/429/5xx, timeout, abort klien) di-refund idempotent (§7.8). Tidak ada resubmit otomatis (§14.3); client timeout tidak memicu retry.

### 10.3 `generate_video_python`

Args:

```json
{
  "script": string (python, ≤20KB),
  "aspect_ratio"?: "16:9" | "9:16",
  "duration_seconds"?: number (2..10),
  "fps"?: number (12..30),
  "title"?: string
}
```

Hanya diekspos saat `plan.videoEngine === "python"` (jalur gratis, atau donatur tanpa kredit cosmos). Model menulis script Python yang menghasilkan frame PNG; backend menjahit MP4 via ffmpeg fixed. Tidak memakai kredit. Hasil sukses (≤2 KB):

```json
{
  "ok": true,
  "fileId": "<ObjectId>",
  "jobId": "<ObjectId>",
  "kind": "video",
  "engine": "python",
  "aspect": "16:9" | "9:16",
  "durationSec": number,
  "expiresAt": "<ISO 8601>",
  "warning"?: string
}
```

`warning` muncul bila ≥90% tapi <100% frame berhasil (stitch parsial, §13.5). Hasil gagal-yang-bisa-diperbaiki (§13.6) — model diharapkan memperbaiki script dan memanggil ulang, maks 3 percobaan per pesan user; percobaan ke-4 → `errorResult("PROVIDER_ERROR", …)` dengan pesan ramah:

```json
{ "ok": false, "stage": "frames" | "sandbox" | "size" | "validate" | "timeout", "stderrTail": string (≤2000 char) }
```

`stderrTail` mentah dari sandbox, sudah dipotong agar total payload ≤2 KB (hasil tool dipotong sistem). Setelah sukses, blok `VideoBlock` di-emit ke FE. `UsageCounter(video_python)` dan `GlobalUsageCounter(python)` bertambah hanya saat sukses (§13.6). Abort klien → job cancelled, sandbox kill, workdir dibersihkan (§14.3).

## 11. Endpoint Preferensi

- `GET /api/me/preferences` → `{ personality: { mode: "auto" | "serious" | "casual" | "playful", note?: string } }`
- `PUT /api/me/preferences` → Body: `{ personality: { mode: string, note?: string } }` (maks 300 char). Mengembalikan objek yang sama.

## 12. Replay stream

Event turn disimpan berurutan dengan `seq` monoton. Replay tidak boleh menyaring tipe event menjadi hanya `run.status`/`research.progress`; replay harus mengembalikan semua tipe event yang tersimpan, termasuk `block.delta`, `block.start`, `block.end`, `tool.start`, `tool.end`, `status`, `clarification.needed`, `clarification.resolved`, `webSources`, `research.progress`, `sources`, `thinking.delta`, `thinking.end`, `activity.upsert`, `media.progress`, `title`, `error`, dan `message.end` bila tersimpan.

Klien melanjutkan replay lewat header `Last-Event-ID` atau query `?after=<seq>`. Server mengirim event dengan `seq > after` secara berurutan. Setiap event replay memakai format SSE `id: <seq>`, `event: <type>`, dan `data` envelope. Sejak Phase 7b, frame **live** (bukan hanya replay) juga membawa `id: <seq>` yang sama dengan urutan `appendTurnEvent` pada receipt, sehingga `Last-Event-ID` frontend terisi saat live. Frame tanpa receipt (`runKey` tidak ada) tetap tidak membawa `id`; klien harus jatuh ke pair recovery.

```json
{
  "runId": string,
  "sessionId": string,
  "sequence": number,
  "timestamp": string,
  "type": string,
  "payload": unknown
}
```

`payload` adalah data asli event. `block.delta` dan tipe lain yang tersimpan wajib ikut pada replay.

Klien yang parser SSE-nya tidak meneruskan field `id` harus melacak `sequence` dari envelope `payload` dan mengirimkannya lewat `?after=` pada request berikutnya; `Last-Event-ID` hanya efektif bila klien meneruskan `id` dari frame SSE.

Catatan implementasi: `replayTurn` di `messagesController.ts` memetakan
setiap event tersimpan memakai `type` dan `payload` aslinya
(`raw.type ?? "run.status"`; `raw.type ? raw.payload : { state: raw.state }`).
Fallback `run.status` hanya dipakai untuk transisi state internal yang
tidak menyertakan `type`. Dengan begitu `block.delta` dan tipe lain pada
§3 ikut terpulihkan lewat replay. Rekaman `scripts/recordSse.ts` di §8
diambil sebelum `userMessageId` ditambahkan ke `message.start`; rekaman
dibiarkan apa adanya sebagai bukti historis, sedangkan kontrak saat ini
selalu menyertakan `userMessageId` sesuai §3.1.
