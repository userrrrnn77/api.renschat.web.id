// src/services/research/skyvernClient.ts
//
// Thin REST client for Skyvern. Endpoints (see docs):
//   POST /v1/run/workflows     body { workflow_id, parameters, webhook_url? }
//   GET  /v1/runs/{run_id}     → { status, output, ... }
//   POST /v1/runs/{run_id}/cancel
// The API is asynchronous: `runWorkflow` returns a run_id; the caller polls
// `getRun` until `isTerminalStatus(status)`.

export type SkyvernRunStatus =
  | "created"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "terminated"
  | "timed_out"
  | "canceled";

export interface SkyvernRunStart {
  run_id: string;
  status: SkyvernRunStatus;
}

export interface SkyvernRunResult {
  run_id: string;
  status: SkyvernRunStatus;
  output?: unknown;
  failure_reason?: string | null;
}

export interface SkyvernClientConfig {
  baseUrl: string;
  apiKey: string;
  requestTimeoutMs: number;
}

export interface SkyvernRunWorkflowInput {
  workflowId: string;
  parameters: Record<string, unknown>;
  webhookUrl?: string;
}

export interface SkyvernClient {
  runWorkflow(input: SkyvernRunWorkflowInput): Promise<SkyvernRunStart>;
  getRun(runId: string): Promise<SkyvernRunResult>;
  cancelRun(runId: string): Promise<void>;
}

const TERMINAL: ReadonlySet<SkyvernRunStatus> = new Set([
  "completed",
  "failed",
  "terminated",
  "timed_out",
  "canceled",
]);

export function isTerminalStatus(status: SkyvernRunStatus): boolean {
  return TERMINAL.has(status);
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}${path}`;
}

export function createFetchSkyvernClient(
  config: SkyvernClientConfig,
): SkyvernClient {
  const headers: Record<string, string> = {
    "x-api-key": config.apiKey,
    "Content-Type": "application/json",
  };

  const fetchJson = async <T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const ac = new AbortController();
    const timer = setTimeout(
      () => ac.abort(new Error("skyvern request timeout")),
      config.requestTimeoutMs,
    );
    timer.unref?.();
    try {
      const res = await fetch(joinUrl(config.baseUrl, path), {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: ac.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`SKYVERN_HTTP_${res.status}: ${text.slice(0, 300)}`);
      }
      if (res.status === 204) return undefined as T;
      return (await res.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    async runWorkflow(input) {
      return fetchJson<SkyvernRunStart>("POST", "/v1/run/workflows", {
        workflow_id: input.workflowId,
        parameters: input.parameters,
        ...(input.webhookUrl ? { webhook_url: input.webhookUrl } : {}),
      });
    },
    async getRun(runId) {
      return fetchJson<SkyvernRunResult>(
        "GET",
        `/v1/runs/${encodeURIComponent(runId)}`,
      );
    },
    async cancelRun(runId) {
      await fetchJson<unknown>(
        "POST",
        `/v1/runs/${encodeURIComponent(runId)}/cancel`,
      );
    },
  };
}
