// src/config/logger.ts
import pino from "pino";
import { env } from "./env.js";

export const logger = pino({
  level: env.NODE_ENV === "development" ? "debug" : "info",
  base: { service: "renschat-backend" },
  redact: {
    paths: [
      // HTTP headers
      "req.headers.authorization",
      "req.headers.cookie",
      "req.headers['x-api-key']",
      "res.headers['set-cookie']",
      // Secrets (env var names — defense-in-depth bila ada yang log env)
      "NVIDIA_API_KEY",
      "JWT_SECRET",
      "LLM_API_KEY",
      "R2_ACCESS_KEY_ID",
      "R2_SECRET_ACCESS_KEY",
      "GOOGLE_CLIENT_SECRET",
      "KOFI_VERIFICATION_TOKEN",
      "METRICS_TOKEN",
      "ADMIN_FLAGS_TOKEN",
      "CRON_SECRET",
      "MONGODB_URI",
      "REDIS_URL",
      // Phase 6 — PII di payload umum (request body + nested)
      "req.body.email",
      "req.body.password",
      "req.body.sha256",
      "*.email",
      "*.password",
      // Phase 6 — provider/SDK error payloads bisa memuat request body
      "err.request.data",
      "err.config.data",
      "err.response.data",
    ],
    censor: "[REDACTED]",
  },
  // Tambahin transport pino-pretty khusus buat environment development
  ...(env.NODE_ENV === "development" && {
    transport: {
      target: "pino-pretty",
      options: {
        colorize: true,
        translateTime: "SYS:standard", // Format waktu jadi YYYY-MM-DD HH:MM:SS
        ignore: "pid,hostname", // Sembunyiin PID dan hostname biar log nggak kepanjangan
        singleLine: true, // Opsional: bikin log satu baris aja kalau message-nya panjang
      },
    },
  }),
});
