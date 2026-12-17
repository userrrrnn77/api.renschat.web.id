import { z } from "zod";

const BoolStr = z.enum(["true", "false"]).transform((v) => v === "true");
const IntStr = z.coerce.number().int();

export const EnvSchema = z
  .object({
    // Core
    NODE_ENV: z
      .enum(["development", "production", "test"])
      .default("development"),
    PORT: IntStr.positive().default(3000),
    // Express `trust proxy`. Default "false" = koneksi langsung; jangan
    // percaya X-Forwarded-* dari peer. Produksi: isi hop/alamat ingress
    // yang diketahui operator (mis. "1" atau "loopback, 10.0.0.0/8").
    TRUST_PROXY: z.string().default("false"),
    MONGODB_URI: z.string().min(1),
    CLIENT_ORIGIN: z
      .string()
      .min(1)
      .transform((v) =>
        v
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    JWT_SECRET: z.string().min(32),
    DEFAULT_TIMEZONE: z.string().default("Asia/Jakarta"),

    // Google OAuth
    GOOGLE_AUTH_ENABLED: BoolStr.default(false),
    GOOGLE_CLIENT_ID: z.string().optional(),
    GOOGLE_CLIENT_SECRET: z.string().optional(),
    GOOGLE_REDIRECT_URI: z.string().url().optional(),
    GOOGLE_POST_LOGIN_REDIRECT: z.string().url().optional(),

    // LLM Provider (Phase 3)
    LLM_PROVIDER: z.enum(["nvidia", "openai_compat"]).default("nvidia"),
    LLM_BASE_URL: z.string().url().optional(),
    LLM_API_KEY: z.string().optional(),
    // Fallback OpenAI key. Hanya dipakai browser-use worker bila
    // BROWSER_USE_MODEL=openai:* dan kunci khusus
    // BROWSER_USE_OPENAI_API_KEY / BROWSER_USE_OPENAI_BASE_URL tidak diisi.
    OPENAI_API_KEY: z.string().min(1).optional(),
    HARNESS_ENABLED: BoolStr.default(true),
    HARNESS_ROUTE_FAST: BoolStr.default(false),
    REASONING_DEFAULT: z
      .enum(["off", "low", "medium", "high"])
      .default("medium"),

    // NVIDIA
    NVIDIA_API_KEY: z.string().min(1),
    NVIDIA_BASE_URL: z
      .string()
      .min(1)
      .default("https://integrate.api.nvidia.com/v1"),
    MODEL_MAIN: z.string().default("nvidia/nemotron-3-ultra-550b-a55b"),
    MODEL_VISION: z
      .string()
      .default("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning"),
    MODEL_FAST: z.string().default("nvidia/nemotron-3.5-lightning-30b-a3b"),
    MODEL_SUMMARY: z.string().optional(),
    MODEL_SAFETY: z
      .string()
      .trim()
      .optional()
      .transform((model) => model || "nvidia/nemotron-3.5-lightning-30b-a3b"),

    // Phase 7 — model fallback. Fallback hanya untuk error sementara
    // (429, 5xx, network) SEBELUM output terlihat. Deadline total
    // mencegah fallback berantai panjang. Default off agar perilaku
    // baseline tidak berubah tanpa opt-in.
    FALLBACK_ENABLED: BoolStr.default(false),
    FALLBACK_MODELS: z.string().default(""),
    FALLBACK_MAX_ATTEMPTS: IntStr.positive().max(5).default(2),
    FALLBACK_DEADLINE_MS: IntStr.positive().default(60_000),
    // Phase 4 — deadline stream provider. First-response berlaku sampai
    // delta semantik pertama; idle dihitung dari delta semantik terakhir.
    // Nilai default sama dengan konstanta lama; yang berubah adalah apa
    // yang dihitung sebagai "kemajuan", bukan angkanya.
    LLM_FIRST_RESPONSE_TIMEOUT_MS: IntStr.positive()
      .max(900_000)
      .default(240_000),
    LLM_IDLE_TIMEOUT_MS: IntStr.positive().max(900_000).default(120_000),
    // Capability lists. Kosong = model support semua capability.
    LLM_TOOL_MODELS: z.string().default(""),
    LLM_VISION_MODELS: z.string().default(""),
    SAFETY_ENABLED: BoolStr.default(true).superRefine((value, ctx) => {
      if (!value && process.env.NODE_ENV === "production") {
        ctx.addIssue({
          code: "custom",
          message: "SAFETY_ENABLED=false is not allowed in production",
        });
      }
    }),
    // Safety classifier (Phase 2). Aligned with PostMessageBody.text max
    // (100_000): the window budget must cover any API-accepted message
    // plus attachment digests, otherwise the guard would silently miss
    // input. Exceeding SAFETY_MAX_TOTAL_CHARS returns
    // SAFETY_INPUT_TOO_LONG (distinct from SAFETY_AMBIGUOUS / UNSAFE).
    SAFETY_TIMEOUT_MS: IntStr.positive().max(120_000).default(8_000),
    SAFETY_TOTAL_TIMEOUT_MS: IntStr.positive().max(600_000).default(20_000),
    SAFETY_WINDOW_CHARS: IntStr.positive().max(50_000).default(12_500),
    // 0 = no overlap. Non-negative so the env default and the runtime
    // override (guard.ts `nonNegativeIntOr`) agree on the same domain.
    SAFETY_WINDOW_OVERLAP_CHARS: IntStr.nonnegative().max(10_000).default(500),
    SAFETY_MAX_WINDOWS: IntStr.positive().max(200).default(32),
    SAFETY_MAX_TOTAL_CHARS: IntStr.positive().max(500_000).default(200_000),
    // Phase 3 — char budget for prior-turn context fed to the classifier.
    // Only the trailing portion of the active branch is kept so the
    // total stays well below SAFETY_MAX_TOTAL_CHARS.
    SAFETY_CONTEXT_MAX_CHARS: IntStr.positive().max(200_000).default(12_000),
    SHOW_REASONING: BoolStr.default(false),
    TOOL_MODE: z.enum(["native", "json"]).default("native"),

    // Clarification (Phase 1)
    CLARIFICATION_ENABLED: BoolStr.default(true),
    CLARIFICATION_TIMEOUT_MS: IntStr.positive().default(120_000),

    // RAG (Phase 2)
    RAG_ENABLED: BoolStr.default(true),
    DOCUMENT_REVIEW_ENABLED: BoolStr.default(false),
    RAG_SMART_EMBEDDING: BoolStr.default(true),
    RAG_TOP_K: IntStr.positive().max(50).default(6),
    RAG_MIN_SIM: z.coerce.number().min(0).max(1).default(0.3),
    RAG_TIMEOUT_MS: IntStr.positive().default(5000),
    CHUNK_TARGET_CHARS: IntStr.positive().default(1800),
    CHUNK_OVERLAP_CHARS: IntStr.positive().default(250),

    // Phase 5 — retrieval identifier + query rewrite + reranker.
    // Semua default aman: identifier aktif (tanpa layanan baru),
    // rewrite aktif (murah, 1 DB lookup), reranker mati (butuh LLM).
    RAG_VECTOR_SCAN_LIMIT: IntStr.positive().max(20_000).default(2000),
    RAG_IDENTIFIER_WEIGHT: z.coerce.number().min(0).max(10).default(1.5),
    RAG_QUERY_REWRITE_ENABLED: BoolStr.default(true),
    RAG_RERANK_ENABLED: BoolStr.default(false),
    RAG_RERANK_CANDIDATES: IntStr.positive().max(50).default(20),
    RAG_RERANK_TIMEOUT_MS: IntStr.positive().max(10_000).default(2000),
    // Phase 6C — native index adapter, reversible via env. Default
    // "mongo" preserves the phase 5 baseline. Activation of "atlas" in
    // production depends on measurement results from
    // scripts/evalPhase6cBaseline.ts, not on code presence. See
    // docs/phase6c-atlas-vector-index.md for the required index and
    // rollback procedure. Do not assume the index exists — the adapter
    // probes readiness at runtime and falls back when allowed.
    RAG_VECTOR_STORE: z.enum(["mongo", "atlas"]).default("mongo"),
    RAG_ATLAS_INDEX_NAME: z.string().min(1).optional(),
    RAG_ATLAS_NUM_CANDIDATES_MULTIPLIER: IntStr.positive().max(100).default(10),
    RAG_ATLAS_READY_CHECK_MS: IntStr.positive().default(60_000),
    RAG_ATLAS_ALLOW_FALLBACK: BoolStr.default(true),

    // Embedding (vector search)
    EMBEDDING_ENABLED: BoolStr.default(false),
    EMBEDDING_MODEL: z.string().default("nvidia/nemotron-3.5-embed-8b"),
    EMBEDDING_DIM: IntStr.positive().default(4096),
    // Phase 2: batas slot eksekusi turn aktif (per user + global).
    TURN_SLOT_USER_MAX: IntStr.positive().default(2),
    TURN_SLOT_GLOBAL_MAX: IntStr.positive().default(3),
    TURN_SLOT_TTL_MS: IntStr.positive().default(90_000),
    TURN_SLOT_HEARTBEAT_MS: IntStr.positive().default(15_000),
    EMBEDDING_BATCH_SIZE: IntStr.positive().max(128).default(32),

    // timeout, retry & concurrency control.
    EMBEDDING_TIMEOUT_MS: IntStr.positive().max(120_000).default(20_000),
    EMBEDDING_MAX_ATTEMPTS: IntStr.positive().max(6).default(3),
    EMBEDDING_RETRY_BASE_MS: IntStr.positive().max(10_000).default(500),
    EMBEDDING_CONCURRENCY: IntStr.positive().max(16).default(4),

    // Web Scrape (Fase 3 + Phase 14 DeepSearch)
    WEB_SCRAPE_ENABLED: BoolStr.default(true),
    WEB_SCRAPE_RENDER_ENABLED: BoolStr.default(false),
    WEB_SCRAPE_TIMEOUT_MS: IntStr.positive().default(15000),
    WEB_SCRAPE_MAX_BYTES: IntStr.positive().default(3 * 1024 * 1024),
    WEB_SCRAPE_HOURLY_LIMIT: IntStr.positive().default(30),
    // Phase 14 — batas redirect, cache sukses, versi ekstraksi.
    WEB_SCRAPE_MAX_REDIRECTS: IntStr.positive().max(20).default(5),
    WEB_SCRAPE_CACHE_ENABLED: BoolStr.default(true),
    WEB_SCRAPE_CACHE_TTL_SECONDS: IntStr.positive()
      .max(7 * 24 * 60 * 60)
      .default(3600),
    WEB_SCRAPE_EXTRACTION_VERSION: z.string().min(1).default("1"),
    // Phase 7 — web reader contract. Per-turn budget caps total attempts
    // across web_scrape and discovery fetches; `WEB_READ_DOMAIN_HOURLY_LIMIT`
    // caps a single (user, domain) per hour; the provider list is limited
    // to readers that declare `enforcesDestinationPolicy: true` (only
    // `builtin` today). Defaults preserve phase 6 behavior for tools and
    // fixture compatibility.
    WEB_READ_MAX_ATTEMPTS_PER_TURN: IntStr.positive().max(100).default(8),
    WEB_READ_DOMAIN_HOURLY_LIMIT: IntStr.positive().default(20),
    WEB_READ_PROVIDERS: z.string().default("builtin"),
    // Phase 16 — Stagehand deterministic read action. Opt-in; tidak
    // pernah masuk WEB_READ_PROVIDERS. Kredensial model terpisah dari
    // NVIDIA_*/LLM_* agar tidak tercampur. Browser selalu ephemeral
    // (launch + close per aksi).
    STAGEHAND_ENABLED: BoolStr.default(false),
    STAGEHAND_ALLOWED_HOSTS: z.string().default(""),
    STAGEHAND_MODEL_NAME: z.string().default(""),
    STAGEHAND_MODEL_API_KEY: z.string().min(1).optional(),
    STAGEHAND_MODEL_BASE_URL: z.string().url().optional(),
    STAGEHAND_HEADLESS: BoolStr.default(true),
    STAGEHAND_CLICK_TIMEOUT_MS: IntStr.positive().max(120_000).default(15_000),
    STAGEHAND_TOTAL_TIMEOUT_MS: IntStr.positive().max(300_000).default(60_000),
    STAGEHAND_MAX_TABLE_ROWS: IntStr.positive().max(5_000).default(500),
    // Phase 17 — browser-use worker (Python terpisah, satu proses per job).
    // Default off; model harus eksplisit dan kompatibel dengan 1.0.9
    // (rilis stabil terakhir di PyPI saat integrasi ini dibuat).
    BROWSER_USE_ENABLED: BoolStr.default(false),
    BROWSER_USE_PYTHON: z.string().min(1).default("python3"),
    BROWSER_USE_MODEL: z.string().min(1).default("bu-4.0"),
    BROWSER_USE_ALLOWED_DOMAINS: z.string().default(""),
    BROWSER_USE_MAX_STEPS: IntStr.positive().max(100).default(25),
    BROWSER_USE_TIMEOUT_MS: IntStr.positive().max(600_000).default(120_000),
    BROWSER_USE_TOKEN_BUDGET: IntStr.positive().default(50_000),
    BROWSER_USE_MAX_CONCURRENCY: IntStr.positive().max(4).default(1),
    BROWSER_USE_HEADLESS: BoolStr.default(true),
    BROWSER_USE_API_KEY: z.string().min(1).optional(),
    BROWSER_USE_OPENAI_API_KEY: z.string().min(1).optional(),
    BROWSER_USE_OPENAI_BASE_URL: z.string().url().optional(),
    // Defense-in-depth: refuse navigation to raw-IP literals (DNS
    // rebinding guard). Default true; only set false for local fixtures
    // served on 127.0.0.1 (see scripts/browserUseSmoke.ts, which passes
    // blockIpAddresses:false to the runner directly).
    BROWSER_USE_BLOCK_IP_ADDRESSES: BoolStr.default(true),

    // Phase 18A — Skyvern workflow (satu workflow bulanan dari portal
    // publik). Default off. API key & workflow_id wajib saat enabled.
    SKYVERN_ENABLED: BoolStr.default(false),
    SKYVERN_BASE_URL: z.string().url().default("https://api.skyvern.com"),
    SKYVERN_API_KEY: z.string().min(1).optional(),
    SKYVERN_WORKFLOW_ID: z.string().min(1).optional(),
    SKYVERN_POLL_INTERVAL_MS: IntStr.positive().default(5_000),
    SKYVERN_MAX_POLL_ATTEMPTS: IntStr.positive().default(60),
    SKYVERN_REQUEST_TIMEOUT_MS: IntStr.positive().default(30_000),
    SKYVERN_JOB_TIMEOUT_MS: IntStr.positive().default(600_000),
    SKYVERN_MAX_CONCURRENCY: IntStr.positive().max(4).default(1),
    // Phase 8 — Crawl4AI (self-host HTTP, Chromium terpisah). Provider
    // opt-in: harus ada di WEB_READ_PROVIDERS dan
    // WEB_READ_ALLOW_DELEGATED_POLICY=true. Token wajib untuk 0.9.x
    // kecuali server hanya bind loopback.
    CRAWL4AI_BASE_URL: z.string().url().optional(),
    CRAWL4AI_API_TOKEN: z.string().min(1).optional(),
    CRAWL4AI_TIMEOUT_MS: IntStr.positive().max(120_000).default(45_000),
    CRAWL4AI_MAX_BYTES: IntStr.positive()
      .max(32 * 1024 * 1024)
      .default(8 * 1024 * 1024),
    CRAWL4AI_CONCURRENCY: IntStr.positive().max(8).default(2),
    WEB_READ_ALLOW_DELEGATED_POLICY: BoolStr.default(false),
    // Phase 9 — Firecrawl (API scrape satu URL, v2). Default mati.
    // Token disimpan di server; URL privat/bertoken dan cookie tidak
    // pernah diteruskan. Fallback berbatas hanya dipakai bila enabled.
    FIRECRAWL_ENABLED: BoolStr.default(false),
    FIRECRAWL_BASE_URL: z.string().url().optional(),
    FIRECRAWL_API_KEY: z.string().min(1).optional(),
    FIRECRAWL_API_VERSION: z.enum(["v1", "v2"]).default("v2"),
    FIRECRAWL_TIMEOUT_MS: IntStr.positive().max(120_000).default(30_000),
    FIRECRAWL_MAX_BYTES: IntStr.positive()
      .max(32 * 1024 * 1024)
      .default(8 * 1024 * 1024),
    // Fallback berbatas lintas-provider per URL. `ENABLED` harus true
    // agar `readWebPage` mencoba provider berikutnya setelah
    // ekstraksi kosong/gagal. `MAX_ATTEMPTS` membatasi jumlah provider
    // yang dicoba per URL (bukan per turn).
    WEB_READ_FALLBACK_ENABLED: BoolStr.default(false),
    WEB_READ_FALLBACK_ON_EMPTY: BoolStr.default(true),
    WEB_READ_FALLBACK_MAX_ATTEMPTS: IntStr.positive().max(5).default(2),
    // Phase 14 Phase 2 — DeepSearch discovery.
    // Default mati; nyalakan bersama provider yang dikonfigurasi.
    DEEP_SEARCH_ENABLED: BoolStr.default(false),
    DEEP_SEARCH_PROVIDER: z.enum(["none", "fixture", "brave"]).default("none"),
    DEEP_SEARCH_BRAVE_API_KEY: z.string().optional(),
    DEEP_SEARCH_MAX_QUERIES: IntStr.positive().max(10).default(3),
    DEEP_SEARCH_MAX_PAGES: IntStr.positive().max(20).default(6),
    DEEP_SEARCH_PARALLEL_READS: IntStr.positive().max(10).default(2),
    DEEP_SEARCH_DEADLINE_MS: IntStr.positive().default(60_000),
    DEEP_SEARCH_PER_PAGE_TIMEOUT_MS: IntStr.positive().default(15_000),
    // Phase 13A — DeepDive. Default off; quick search tetap default.
    // Budget per turn: jumlah putaran, halaman, dan deadline. "Biaya"
    // = jumlah panggilan provider (`maxRounds`) + halaman yang dibaca
    // (`maxPages`); tidak ada panggilan LLM tambahan untuk dekomposisi.
    DEEP_DIVE_ENABLED: BoolStr.default(false),
    DEEP_DIVE_MAX_ROUNDS: IntStr.positive().max(5).default(3),
    DEEP_DIVE_MAX_TOTAL_PAGES: IntStr.positive().max(30).default(12),

    PERSONALITY_ENABLED: BoolStr.default(true),
    // Phase 3 — opt-in structured dump preview untuk attachment teks
    // yang melebihi budget. Default off agar perilaku lama dipertahankan.
    DUMP_PREVIEW_ENABLED: BoolStr.default(false),
    // Phase 4 — opt-in bounded evidence read sebelum model men-stream
    // teks. Default off; hanya aktif bila DUMP_PREVIEW_ENABLED juga
    // menghasilkan metadata cakupan parsial.
    EVIDENCE_READ_ENABLED: BoolStr.default(false),

    // Phase 1 — narasi progres publik opsional dari model. Default off
    // pada rollout; turn tertentu bisa mengaktifkan lewat AgentInput.
    PUBLIC_PROGRESS_NARRATION_ENABLED: BoolStr.default(false),

    // Limits
    MAX_TOOL_ITERATIONS: IntStr.positive().default(8),
    TURN_MAX_TOOL_CALLS: IntStr.positive().max(128).default(16),
    TURN_OUTPUT_TOKEN_BUDGET: IntStr.positive().default(65536),
    TURN_AGENT_TIMEOUT_MS: IntStr.positive().max(3600000).default(900000),
    MAX_OUTPUT_TOKENS: IntStr.positive().default(4096),
    HISTORY_TOKEN_BUDGET: IntStr.positive().default(24_000),
    TURN_CONTEXT_TOKEN_TARGET: IntStr.positive().default(48000),
    ATTACH_INLINE_TOKEN_BUDGET: IntStr.positive().default(12_000),
    MAX_UPLOAD_MB: IntStr.positive().default(20),
    MAX_OCR_PAGES: IntStr.positive().default(15),
    MAX_DOC_CHARS: IntStr.positive().default(2_000_000),
    PDF_CONCURRENCY: IntStr.positive().default(1),

    // Storage
    R2_ACCOUNT_ID: z.string().min(1),
    R2_ACCESS_KEY_ID: z.string().min(1),
    R2_SECRET_ACCESS_KEY: z.string().min(1),
    R2_BUCKET: z.string().min(1),
    R2_PUBLIC_URL: z.string().min(1).optional(),
    REDIS_URL: z.string().url().optional(),

    // Semantic Answer Cache (Phase 9)
    SEMANTIC_CACHE_ENABLED: BoolStr.default(false),
    SEMANTIC_CACHE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.9),
    SEMANTIC_CACHE_TTL_SECONDS: IntStr.positive()
      .max(30 * 24 * 60 * 60)
      .default(7 * 24 * 60 * 60),
    SEMANTIC_CACHE_MAX_ENTRIES: IntStr.positive().max(1000).default(20),

    // Phase 6 — kuota token harian (UTC). Default OFF untuk rollback aman.
    // Unit = token provider (reported + estimated). Media/non-token tetap
    // di UsageCounter (fase 7). `TOKEN_QUOTA_RESERVE_TOKENS` sebaiknya
    // >= TURN_OUTPUT_TOKEN_BUDGET agar `reserved` tidak pernah negatif.
    TOKEN_QUOTA_ENABLED: BoolStr.default(false),
    TOKEN_QUOTA_DAILY_LIMIT: IntStr.positive().default(500_000),
    TOKEN_QUOTA_RESERVE_TOKENS: IntStr.positive().default(65_536),
    TOKEN_QUOTA_RESERVATION_TTL_MS: IntStr.positive().default(15 * 60_000),
    TOKEN_QUOTA_RECOVERY_INTERVAL_MS: IntStr.positive().default(60_000),
    TOKEN_QUOTA_DAY_RETENTION_DAYS: IntStr.positive().default(90),

    // Prompt Cache (Phase 2)
    PROMPT_CACHE_ENABLED: BoolStr.default(true),
    PROMPT_CACHE_TTL_SECONDS: IntStr.positive()
      .max(7 * 24 * 60 * 60)
      .default(24 * 60 * 60),
    PROMPT_CACHE_MAX_BYTES: IntStr.positive().default(262_144),

    // Auth sessions (Phase 10)
    AUTH_ACCESS_TTL_SECONDS: IntStr.positive().default(900),
    AUTH_REFRESH_TTL_SECONDS: IntStr.positive().default(30 * 24 * 60 * 60),
    AUTH_REFRESH_GRACE_SECONDS: IntStr.positive().default(30),
    AUTH_CACHE_TTL_SECONDS: IntStr.positive().default(30),

    // Rate limit Redis fallback (Phase 7)
    RATE_LIMIT_REDIS_TIMEOUT_MS: IntStr.positive().max(10_000).default(1500),
    RATE_LIMIT_REDIS_COOLDOWN_MS: IntStr.positive().max(300_000).default(5000),
    RATE_LIMIT_MEMORY_MAX_ENTRIES: IntStr.positive()
      .max(1_000_000)
      .default(10_000),
    RATE_LIMIT_MEMORY_SWEEP_MS: IntStr.positive().max(600_000).default(60_000),

    // Media generation — storage & flush (Fase 1)
    ASSET_TTL_HOURS: IntStr.positive()
      .max(24 * 7)
      .default(24),
    ASSET_URL_TTL_SECONDS: IntStr.positive().default(3600),
    CRON_SECRET: z.string().min(16).optional(),
    ENABLE_IN_PROCESS_SCHEDULER: BoolStr.default(false),

    // Observability (Phase 4)
    METRICS_TOKEN: z.string().min(16).optional(),
    // Phase 1 — kredensial khusus operasi admin flag. Tidak boleh
    // kosong atau sama dengan METRICS_TOKEN (divalidasi di superRefine).
    ADMIN_FLAGS_TOKEN: z.string().min(16).optional(),

    // Media generation — image, entitlement, budget (Fase 2)
    MEDIA_ENABLED: BoolStr.default(true),
    GLOBAL_DAILY_CAP_FLUX2: IntStr.positive().default(2000),
    GLOBAL_DAILY_CAP_FLUX3: IntStr.positive().default(500),
    GLOBAL_DAILY_CAP_COSMOS: IntStr.positive().default(100),
    GLOBAL_DAILY_CAP_PYTHON: IntStr.positive().default(1000),
    NEW_ACCOUNT_DAILY_FACTOR: z.coerce.number().min(0).max(1).default(0.5),
    IMAGE_FREE_DAILY_LIMIT: IntStr.positive().default(20),
    VIDEO_PYTHON_DAILY_LIMIT: IntStr.positive().default(5),
    FLUX2_STEPS: IntStr.positive().default(4),
    FLUX3_STEPS: IntStr.positive().max(50).default(30),
    FLUX3_CFG_SCALE: z.coerce.number().min(0).max(20).default(3.5),
    IMAGE_TIMEOUT_MS: IntStr.positive().default(60000),
    GEN_GLOBAL_CONCURRENCY: IntStr.positive().default(3),
    QUEUE_MAX_WAIT_MS: IntStr.positive().default(120000),
    KOFI_PAGE_URL: z.string().url().optional(),

    // Media generation — Ko-fi (Fase 3, §9, §16)
    KOFI_VERIFICATION_TOKEN: z.string().min(1).optional(),
    DONATION_MIN_BY_CURRENCY: z
      .string()
      .default('{"USD":3}')
      .transform((v, ctx) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(v);
        } catch {
          ctx.addIssue({
            code: "custom",
            message: "DONATION_MIN_BY_CURRENCY is not valid JSON",
          });
          return z.NEVER;
        }
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          Array.isArray(parsed)
        ) {
          ctx.addIssue({
            code: "custom",
            message: "DONATION_MIN_BY_CURRENCY must be a JSON object",
          });
          return z.NEVER;
        }
        const result: Record<string, number> = {};
        for (const [k, val] of Object.entries(parsed)) {
          if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
            ctx.addIssue({
              code: "custom",
              message: `Invalid minimum for currency ${k}`,
            });
            return z.NEVER;
          }
          result[k.toUpperCase()] = val;
        }
        return result;
      }),
    DONATION_STACK_BY_AMOUNT: BoolStr.default(false),
    CREDITS_IMAGE_PER_DONATION: IntStr.positive().default(10),
    CREDITS_VIDEO_PER_DONATION: IntStr.positive().default(4),

    // Media generation — video cosmos (Fase 4, §12, §16)
    COSMOS_TIMEOUT_MS: IntStr.positive().default(600000),
    COSMOS_NUM_FRAMES: IntStr.positive().default(97),
    COSMOS_TRANSCODE_H264: BoolStr.default(true),
    JOB_STALE_MS: IntStr.positive().default(900000),
    VIDEO_GLOBAL_CONCURRENCY: IntStr.positive().default(2),

    // Media generation — video python sandbox (Fase 5, §13, §16)
    SANDBOX_MODE: z.enum(["docker", "local-unsafe"]).default("docker"),
    SANDBOX_IMAGE: z.string().min(1).default("renschat-sandbox"),
    SANDBOX_TIMEOUT_MS: IntStr.positive().default(120000),
    // Total byte budget untuk tmpfs /work: script + frames + out.mp4.
    SANDBOX_MAX_WORK_BYTES: IntStr.positive()
      .max(2 * 1024 * 1024 * 1024)
      .default(256 * 1024 * 1024),
    PY_VIDEO_LOW_RES: BoolStr.default(false),

    // Worker lokal (Phase 12)
    WORKER_ENABLED: BoolStr.default(false),

    // Workspace lifecycle (Phase 1)
    WORKSPACE_ENABLED: BoolStr.default(false),
    WORKSPACE_ROOT: z.string().min(1).default("/var/renschat/workspaces"),
    WORKSPACE_IDLE_TTL_MS: IntStr.positive().default(20 * 60 * 1000),
    WORKSPACE_HARD_TTL_MS: IntStr.positive().default(2 * 60 * 60 * 1000),
    WORKSPACE_REAPER_INTERVAL_MS: IntStr.positive().default(5 * 60 * 1000),
    WORKSPACE_HEARTBEAT_STALE_MS: IntStr.positive().default(60 * 1000),
    // Kuota run terpisah dari jumlah workspace idle.
    WORKSPACE_MAX_ACTIVE_PER_USER: IntStr.positive().default(5),
    // Scratch dibatasi per user dan global (byte).
    WORKSPACE_SCRATCH_USER_BYTES: IntStr.positive().default(64 * 1024 * 1024),
    WORKSPACE_SCRATCH_GLOBAL_BYTES: IntStr.positive().default(
      2 * 1024 * 1024 * 1024,
    ),

    // Phase 2 — file API & runner Bun terisolasi.
    // Batas per-file dan total workspace (fine-grained) di samping
    // kuota scratch per-user/global di atas.
    WORKSPACE_FILE_MAX_BYTES: IntStr.positive().default(1024 * 1024),
    WORKSPACE_FILE_MAX_COUNT: IntStr.positive().default(500),
    WORKSPACE_FILE_TOTAL_BYTES: IntStr.positive().default(32 * 1024 * 1024),
    WORKSPACE_DIFF_MAX_BYTES: IntStr.positive().default(64 * 1024),
    // Runner (Bun/TypeScript). Default mati; harus diaktifkan eksplisit
    // setelah image di-build (lihat scripts/build-runner-image.ts).
    WORKSPACE_RUN_ENABLED: BoolStr.default(false),
    WORKSPACE_RUN_IMAGE: z.string().min(1).default("renschat-bun-runner"),
    WORKSPACE_RUN_TIMEOUT_MS: IntStr.positive()
      .max(30 * 60_000)
      .default(60_000),
    WORKSPACE_RUN_MAX_OUTPUT_BYTES: IntStr.positive().default(256 * 1024),
    WORKSPACE_RUN_MEMORY: z.string().min(1).default("512m"),
    WORKSPACE_RUN_CPUS: z.coerce.number().positive().default(1),
    WORKSPACE_RUN_PIDS: IntStr.positive().default(128),
    // Default 1 run global pada VPS.
    WORKSPACE_RUN_GLOBAL_CONCURRENCY: IntStr.positive().max(16).default(1),
    // Phase 2 — tool gate independen dari lifecycle/runner. Sudah dibaca
    // src/services/tools/workspace.ts (flags().WORKSPACE_TOOLS_ENABLED)
    // tetapi belum ada di schema sehingga selalu undefined. Default true
    // mempertahankan perilaku Phase 1.
    WORKSPACE_TOOLS_ENABLED: BoolStr.default(true),
    // Phase 2 — job queue & lease. Lease > heartbeat agar satu miss
    // tidak langsung meng- orphan job. Polling 750 ms supaya jobId
    // yang diadvertise tool `workspace_check` cepat naik ke running.
    WORKSPACE_JOB_LEASE_MS: IntStr.positive().default(30_000),
    WORKSPACE_JOB_HEARTBEAT_MS: IntStr.positive().default(3_000),
    WORKSPACE_JOB_POLL_MS: IntStr.positive().default(750),
    // Retensi output tersimpan. Runner tetap drain penuh; yang dibatasi
    // hanya copy yang disimpan ke stdout/stderr/logs.
    WORKSPACE_JOB_LOG_BYTES: IntStr.positive()
      .max(4 * 1024 * 1024)
      .default(64 * 1024),
    WORKSPACE_JOB_LOG_ENTRIES: IntStr.positive().max(2000).default(200),
    // Batas antrean: queued yang menunggu > ini expired tanpa replay.
    // Bound efektif = min(nilai ini, hardExpiresAt - queuedAt).
    WORKSPACE_JOB_QUEUE_MAX_WAIT_MS: IntStr.positive()
      .max(60 * 60 * 1000)
      .default(120_000),
    // Backstop recovery di proses API. Berjalan juga saat WORKER_ENABLED
    // = true supaya worker yang mati tidak ikut mematikan satu-satunya
    // recovery. Claim atomik → aman untuk multi-replica.
    WORKSPACE_JOB_RECOVERY_INTERVAL_MS: IntStr.positive()
      .max(5 * 60_000)
      .default(15_000),
    WORKER_ID: z.string().min(1).optional(),
    WORKER_LEASE_MS: IntStr.positive().default(90_000),
    WORKER_HEARTBEAT_MS: IntStr.positive().default(30_000),
    WORKER_POLL_MS: IntStr.positive().default(2_000),
    WORKER_MAX_ATTEMPTS: IntStr.positive().default(3),
    WORKER_CONCURRENCY_INGEST: IntStr.positive().default(2),
    WORKER_CONCURRENCY_EMBED: IntStr.positive().default(2),
    WORKER_CONCURRENCY_GENERATION: IntStr.positive().default(2),
    WORKER_CONCURRENCY_SUMMARY: IntStr.positive().default(1),
    WORKER_DRAIN_MS: IntStr.positive().default(20_000),
    // Phase 10 — retry backoff.
    WORKER_BACKOFF_BASE_MS: IntStr.positive().default(1000),
    WORKER_BACKOFF_MAX_MS: IntStr.positive().default(60_000),
    WORKER_BACKOFF_JITTER_RATIO: z.coerce.number().min(0).max(1).default(0.3),

    // Phase 9 — data export & account deletion
    EXPORT_TTL_HOURS: IntStr.positive()
      .max(24 * 30)
      .default(48),
    EXPORT_MAX_BYTES: IntStr.positive().default(100 * 1024 * 1024),
    EXPORT_SIGNED_URL_TTL_SECONDS: IntStr.positive().default(3600),
    EXPORT_JOB_BATCH: IntStr.positive().default(3),
    DELETION_GRACE_DAYS: IntStr.positive().max(365).default(30),
    DELETION_JOB_BATCH: IntStr.positive().default(1),
    DELETION_BACKUP_RETENTION_DAYS: IntStr.positive().default(7),
  })
  .superRefine((val, ctx) => {
    if (val.LLM_PROVIDER === "openai_compat") {
      if (!val.LLM_BASE_URL) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "LLM_BASE_URL wajib diisi jika LLM_PROVIDER=openai_compat",
          path: ["LLM_BASE_URL"],
        });
      }
      if (!val.LLM_API_KEY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "LLM_API_KEY wajib diisi jika LLM_PROVIDER=openai_compat",
          path: ["LLM_API_KEY"],
        });
      }
    }
    if (val.GOOGLE_AUTH_ENABLED) {
      if (!val.GOOGLE_CLIENT_ID) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "GOOGLE_CLIENT_ID wajib diisi jika GOOGLE_AUTH_ENABLED=true",
          path: ["GOOGLE_CLIENT_ID"],
        });
      }
      if (!val.GOOGLE_CLIENT_SECRET) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "GOOGLE_CLIENT_SECRET wajib diisi jika GOOGLE_AUTH_ENABLED=true",
          path: ["GOOGLE_CLIENT_SECRET"],
        });
      }
      if (!val.GOOGLE_REDIRECT_URI) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "GOOGLE_REDIRECT_URI wajib diisi jika GOOGLE_AUTH_ENABLED=true",
          path: ["GOOGLE_REDIRECT_URI"],
        });
      }
    }
    if ((val.COSMOS_NUM_FRAMES - 1) % 4 !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "COSMOS_NUM_FRAMES must follow 4k+1 pattern",
        path: ["COSMOS_NUM_FRAMES"],
      });
    }
    if (val.SANDBOX_MODE === "local-unsafe" && val.NODE_ENV === "production") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "SANDBOX_MODE=local-unsafe tidak diizinkan di production (§13.2)",
        path: ["SANDBOX_MODE"],
      });
    }
    if (val.RAG_VECTOR_STORE === "atlas" && !val.RAG_ATLAS_INDEX_NAME) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "RAG_ATLAS_INDEX_NAME wajib diisi jika RAG_VECTOR_STORE=atlas",
        path: ["RAG_ATLAS_INDEX_NAME"],
      });
    }
    if (
      val.DEEP_SEARCH_PROVIDER === "brave" &&
      !val.DEEP_SEARCH_BRAVE_API_KEY
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "DEEP_SEARCH_BRAVE_API_KEY wajib diisi jika DEEP_SEARCH_PROVIDER=brave",
        path: ["DEEP_SEARCH_BRAVE_API_KEY"],
      });
    }
    if (val.FIRECRAWL_ENABLED) {
      if (!val.FIRECRAWL_BASE_URL) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "FIRECRAWL_BASE_URL wajib diisi jika FIRECRAWL_ENABLED=true",
          path: ["FIRECRAWL_BASE_URL"],
        });
      }
      if (!val.FIRECRAWL_API_KEY && val.NODE_ENV === "production") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "FIRECRAWL_API_KEY wajib di production (layanan self-host tanpa auth hanya untuk loopback)",
          path: ["FIRECRAWL_API_KEY"],
        });
      }
    }
    if (
      val.WEB_READ_PROVIDERS.split(",")
        .map((name) => name.trim())
        .includes("crawl4ai")
    ) {
      if (!val.CRAWL4AI_BASE_URL) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "CRAWL4AI_BASE_URL wajib diisi jika WEB_READ_PROVIDERS memuat crawl4ai",
          path: ["CRAWL4AI_BASE_URL"],
        });
      }
      if (!val.WEB_READ_ALLOW_DELEGATED_POLICY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "WEB_READ_ALLOW_DELEGATED_POLICY=true wajib untuk provider crawl4ai (kebijakan tujuan didelegasikan ke server Crawl4AI)",
          path: ["WEB_READ_ALLOW_DELEGATED_POLICY"],
        });
      }
    }
    if (val.STAGEHAND_ENABLED) {
      if (!val.STAGEHAND_ALLOWED_HOSTS.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "STAGEHAND_ALLOWED_HOSTS wajib diisi jika STAGEHAND_ENABLED=true",
          path: ["STAGEHAND_ALLOWED_HOSTS"],
        });
      }
      if (!val.STAGEHAND_MODEL_NAME.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "STAGEHAND_MODEL_NAME wajib diisi jika STAGEHAND_ENABLED=true",
          path: ["STAGEHAND_MODEL_NAME"],
        });
      }
      if (!val.STAGEHAND_MODEL_API_KEY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "STAGEHAND_MODEL_API_KEY wajib diisi jika STAGEHAND_ENABLED=true (kunci terpisah dari NVIDIA_*/LLM_*)",
          path: ["STAGEHAND_MODEL_API_KEY"],
        });
      }
      // Stagehand v4 removed `baseURL` from the built-in model config and
      // validates model names against a per-provider list (openai/,
      // anthropic/, google/, groq/, cerebras/). A custom endpoint must go
      // through the bring-your-own-LLM callback, which requires an
      // explicit base URL.
      //
      // `openai/` prefix is ambiguous: it's the native selector for the
      // OpenAI provider, but users also copy it from OpenRouter/OpenAI
      // docs when targeting any OpenAI-compatible endpoint (NVIDIA
      // Integrate, vLLM, Ollama). With `baseURL` present the endpoint is
      // OpenAI-compatible, so the prefix is stripped and treated as
      // redundant. The other native prefixes (anthropic/google/groq/
      // cerebras) map to non-OpenAI APIs and cannot be routed through an
      // OpenAI-compatible callback — reject them.
      const NATIVE_PREFIX = /^(openai|anthropic|google|groq|cerebras)\//;
      const OPENAI_PREFIX = /^openai\//;
      const NON_OPENAI_NATIVE_PREFIX = /^(anthropic|google|groq|cerebras)\//;
      if (val.STAGEHAND_MODEL_BASE_URL) {
        if (NON_OPENAI_NATIVE_PREFIX.test(val.STAGEHAND_MODEL_NAME)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              "Prefix anthropic/, google/, groq/, cerebras/ memakai API non-OpenAI sehingga tidak bisa diarahkan ke STAGEHAND_MODEL_BASE_URL. Hapus prefix dan pakai nama model dari endpoint apa adanya. Prefix openai/ diperbolehkan dan akan di-strip otomatis.",
            path: ["STAGEHAND_MODEL_NAME"],
          });
        }
        // `openai/` with baseURL is allowed; stagehandNvidia strips it.
      } else if (!NATIVE_PREFIX.test(val.STAGEHAND_MODEL_NAME)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "STAGEHAND_MODEL_BASE_URL wajib diisi bila STAGEHAND_MODEL_NAME bukan salah satu provider native Stagehand (openai/, anthropic/, google/, groq/, cerebras/).",
          path: ["STAGEHAND_MODEL_BASE_URL"],
        });
      }
      void OPENAI_PREFIX;
    }
    if (val.SKYVERN_ENABLED) {
      if (!val.SKYVERN_API_KEY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "SKYVERN_API_KEY wajib diisi jika SKYVERN_ENABLED=true (kunci dari Skyvern Cloud atau kredensial self-host)",
          path: ["SKYVERN_API_KEY"],
        });
      }
      if (!val.SKYVERN_WORKFLOW_ID) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "SKYVERN_WORKFLOW_ID wajib diisi jika SKYVERN_ENABLED=true (id workflow permanen, prefix `wpid_`)",
          path: ["SKYVERN_WORKFLOW_ID"],
        });
      }
    }
    if (val.BROWSER_USE_ENABLED) {
      if (!val.BROWSER_USE_ALLOWED_DOMAINS.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "BROWSER_USE_ALLOWED_DOMAINS wajib diisi jika BROWSER_USE_ENABLED=true",
          path: ["BROWSER_USE_ALLOWED_DOMAINS"],
        });
      }
      const model = val.BROWSER_USE_MODEL.trim();
      const supported =
        /^bu-/.test(model) || /^(openai|anthropic|google|groq):/.test(model);
      if (!supported) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "BROWSER_USE_MODEL harus salah satu dari bu-* atau prefix openai:/anthropic:/google:/groq: (browser-use 1.0.9)",
          path: ["BROWSER_USE_MODEL"],
        });
      }
      if (/^bu-/.test(model) && !val.BROWSER_USE_API_KEY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "BROWSER_USE_API_KEY wajib untuk model bu-* (gateway Browser Use)",
          path: ["BROWSER_USE_API_KEY"],
        });
      }
      if (/^openai:/.test(model)) {
        if (!val.BROWSER_USE_OPENAI_API_KEY && !val.OPENAI_API_KEY) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              "BROWSER_USE_OPENAI_API_KEY (atau OPENAI_API_KEY) wajib untuk model openai:*",
            path: ["BROWSER_USE_OPENAI_API_KEY"],
          });
        }
        if (!val.BROWSER_USE_OPENAI_BASE_URL && !val.OPENAI_API_KEY) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              "BROWSER_USE_OPENAI_BASE_URL wajib bila memakai kunci kustom (bukan OPENAI_API_KEY)",
            path: ["BROWSER_USE_OPENAI_BASE_URL"],
          });
        }
      }
    }
    if (
      val.ADMIN_FLAGS_TOKEN !== undefined &&
      val.METRICS_TOKEN !== undefined &&
      val.ADMIN_FLAGS_TOKEN === val.METRICS_TOKEN
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "ADMIN_FLAGS_TOKEN tidak boleh sama dengan METRICS_TOKEN",
        path: ["ADMIN_FLAGS_TOKEN"],
      });
    }
  });

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment variables:");
  console.error(z.treeifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;
export const SUMMARY_MODEL = env.MODEL_SUMMARY ?? env.MODEL_FAST;
