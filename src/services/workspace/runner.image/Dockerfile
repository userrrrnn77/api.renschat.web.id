# runner.image/Dockerfile
#
# Phase 2 — image Bun + TypeScript untuk workspace runner.
# Build: docker build -t renschat-bun-runner src/services/workspace/runner.image
#
# Karakteristik:
#   - Bun terpin (1.3 track) + TypeScript terpin, keduanya offline-ready.
#   - Non-root. Workdir /work harus di-mount rw oleh caller.
#   - Root FS read-only (flag docker), /tmp tmpfs.
#   - Tidak ada secret, tidak ada socket Docker, tidak ada host mount
#     selain /work.

FROM oven/bun:1.3.10-slim

# JANGAN sentuh /usr/local/bin/bun (binary asli base image).
#
# `bun add -g` di slim image ini TIDAK menaruh `tsc` di BUN_INSTALL/bin
# (perilaku bergantung pada setting base image). Selain itu, `tsc`
# adalah skrip Node.js dengan shebang `#!/usr/bin/env node`, sementara
# binary `node` tidak tersedia di image.
#
# Solusi deterministik: install lokal di /opt/ts, lalu buat wrapper
# /usr/local/bin/tsc yang mengeksekusi `bun /opt/ts/.../tsc` (bun
# kompatibel sebagai interpreter skrip Node sederhana).
RUN mkdir -p /opt/ts \
 && cd /opt/ts \
 && bun add typescript@5.6.3 \
 && printf '#!/bin/sh\nexec /usr/local/bin/bun /opt/ts/node_modules/typescript/bin/tsc "$@"\n' > /usr/local/bin/tsc \
 && chmod 0755 /usr/local/bin/tsc \
 && /usr/local/bin/tsc --version \
 && command -v bun \
 && command -v tsc \
 && bun --version

USER 65534:65534
WORKDIR /work