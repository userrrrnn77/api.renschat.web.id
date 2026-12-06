# Phase 7 — Load test lokal/staging

Status: **fixture baseline siap dijalankan; hasil provider aktual dan
VPS pending**.

## 1. Skenario

| ID | Label | User × Turn | Catatan |
| --- | --- | --- | --- |
| `s1-light-chat` | Chat ringan | 1 × 1 | Teks singkat, tanpa lampiran |
| `s2-large-document` | Chat dengan dokumen besar | 1 × 1 | Lampiran ~2 MB (fixture); retrieval hanya terukur di live |
| `s3-concurrent-saturated` | Turn bersamaan sampai slot penuh | 2 × 2 | Default user max 2, global max 3 → 3 accepted, 1 rejected |
| `s4-mixed-media` | Chat + satu job media | 2 × 2 | Chat dan media memakai slot yang sama |

Definisi skenario ada di `scripts/phase7Scenarios.ts`. Harapan dihitung
ulang setiap runtime dari `TURN_SLOT_USER_MAX` / `TURN_SLOT_GLOBAL_MAX`,
jadi mengubah env tidak memecah skrip.

## 2. Menjalankan

### Fixture (baseline otomatis)

```bash
bun run eval:phase7:fixture