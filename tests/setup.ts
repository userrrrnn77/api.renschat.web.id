// tests/setup.ts
// Minimal env vars so importing src/config/env.ts does not exit.
// Actual secrets are dummy values — tests never call external services.

import { afterAll, mock } from "bun:test";
import { dirname, resolve, sep } from "node:path";

const SETUP: Record<string, string> = {
  NODE_ENV: "test",
  MONGODB_URI: "mongodb://127.0.0.1:27017/genui-test",
  JWT_SECRET: "x".repeat(48),
  CLIENT_ORIGIN: "http://localhost:5173",
  NVIDIA_API_KEY: "nvapi-test",
  R2_ACCOUNT_ID: "test-account",
  R2_ACCESS_KEY_ID: "test-key",
  R2_SECRET_ACCESS_KEY: "test-secret",
  R2_BUCKET: "test-bucket",
};

for (const [k, v] of Object.entries(SETUP)) {
  process.env[k] ??= v;
}

// Test tidak boleh memakai database dari .env.
process.env.MONGODB_URI =
  process.env.TEST_MONGODB_URI ?? "mongodb://127.0.0.1:27017/genui-test";

const redisModule = resolve(import.meta.dir, "../src/config/redis.ts");
function disconnectRedis() {
  require.cache[redisModule]?.exports?.redisClient?.disconnect?.();
}

// Use a separate database per workspace suite on one fallback mongod.
let workspaceMongo: import("mongodb-memory-server").MongoMemoryServer | undefined;
let databaseId = 0;

export async function workspaceMongoUri(): Promise<string> {
  if (!workspaceMongo) {
    const { MongoMemoryServer } = await import("mongodb-memory-server");
    workspaceMongo = await MongoMemoryServer.create();
  }
  return workspaceMongo.getUri(`workspace_${++databaseId}`);
}

// mongodb-memory-server allows two 10s waits per child (mongod and its
// watchdog). Await cleanup and surface errors independently of test deadlines.
afterAll(async () => {
  try {
    disconnectRedis();
  } finally {
    await workspaceMongo?.stop();
  }
}, 45_000);

// Bun 1.3 shares module mocks and import-time config across test files.
// Reset them before resolving the next entry, before any static imports run.
const initialEnv = { ...process.env };
const resetDirs = [
  resolve(import.meta.dir, "../src"),
  resolve(import.meta.dir, "../scripts"),
  import.meta.dir,
  // These two packages are mocked by integration/eval files. Reload the
  // whole package so its entry point and internal exports stay in sync.
  dirname(require.resolve("ioredis/package.json")),
  dirname(require.resolve("playwright/package.json")),
].map((dir) => dir + sep);
let firstFile = true;
const isolation: Bun.BunPlugin = {
  name: "renschat-test-isolation",
  setup(build) {
    build.onResolve({ filter: /\.test\.ts$/ }, ({ importer }) => {
      if (importer) return undefined;
      if (firstFile) {
        firstFile = false;
        return undefined;
      }
      // mock.restore() restores spies. mock.module() also registers loaders.
      mock.restore();
      Bun.plugin.clearAll();
      disconnectRedis();
      for (const id of Object.keys(require.cache)) {
        if (id === import.meta.path || id.endsWith(".test.ts")) continue;
        if (resetDirs.some((dir) => id.startsWith(dir))) {
          delete require.cache[id];
        }
      }
      for (const key of Object.keys(process.env)) {
        if (!(key in initialEnv)) delete process.env[key];
      }
      Object.assign(process.env, initialEnv);
      Bun.plugin(isolation);
      return undefined;
    });
  },
};
Bun.plugin(isolation);
