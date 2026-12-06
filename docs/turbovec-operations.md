# TurboVec operations (Phase 2–5)

Dokumen operasional untuk sidecar indeks TurboVec. Berisi perintah
konkret untuk instalasi, start, sync, pengukuran, aktivasi primary,
dan rollback. Tidak ada rahasia, token, isi `.env`, teks user, atau
embedding di sini.

## Ringkasan mode

| `TURBOVEC_MODE` | Jawaban | Shadow | Gunakan untuk |
|---|---|---|---|
| `off` (default) | Store lama (Mongo/Atlas) | tidak ada | Baseline, rollback |
| `shadow` | Store lama; TurboVec diukur di background | ya | Persiapan sebelum primary |
| `primary` | TurboVec dulu untuk scope yang didukung & snapshot lengkap; fallback sekali ke store lama | tidak ada | Produksi setelah bukti |

Env lain:

- `TURBOVEC_SOCKET_PATH` (wajib absolut saat mode ≠ `off`)
- `TURBOVEC_DATA_DIR` (wajib absolut untuk `syncTurboVec.ts` dan untuk `--mode=db` di eval)
- `TURBOVEC_SHADOW_SAMPLE_RATE`, `TURBOVEC_SHADOW_MAX_INFLIGHT`, `TURBOVEC_SHADOW_TIMEOUT_MS` — hanya `shadow`
- `TURBOVEC_PRIMARY_TIMEOUT_MS` — hanya `primary`; batas satu lookup sebelum fallback (default 250 ms, maks 5000)
- `TURBOVEC_MAX_K`, `TURBOVEC_MAX_BATCH`, `TURBOVEC_MAX_DIM`, `TURBOVEC_TIMEOUT_MS` — klien

Backend lama selalu tersedia; mode baru default `off`.

## Prasyarat

- Mongo produksi reachable dari host VPS (untuk `--env-file=.env`).
- `EMBEDDING_MODEL`/`EMBEDDING_DIM` sama di produksi dan sidecar. Sidecar menolak vektor dengan dim yang tidak cocok.
- Akses tulis ke `$HOME/.venvs/` (Python) dan ke direktori data di luar checkout.

## 1. Instalasi

### 1a. Lokal

```bash
# dari root backend
python3 -m venv "$HOME/.venvs/renschat-turbovec"
"$HOME/.venvs/renschat-turbovec/bin/pip" install -r services/turbovec/requirements.txt