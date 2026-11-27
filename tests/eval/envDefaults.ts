const defaults: Record<string, string> = {
  MONGODB_URI: "mongodb://127.0.0.1:27017/renschat-eval",
  CLIENT_ORIGIN: "http://localhost:5173",
  JWT_SECRET: "eval-secret-eval-secret-eval-secret-0000",
  NVIDIA_API_KEY: "eval-offline",
  R2_ACCOUNT_ID: "eval",
  R2_ACCESS_KEY_ID: "eval",
  R2_SECRET_ACCESS_KEY: "eval",
  R2_BUCKET: "eval",
};

for (const [key, value] of Object.entries(defaults)) {
  process.env[key] ??= value;
}
