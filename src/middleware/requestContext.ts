// src/middleware/requestContext.ts

import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { observeHttp } from "../services/metrics/metrics.js";

const TRACE_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;

export function resolveTraceId(raw: unknown): string {
  return typeof raw === "string" && TRACE_ID_RE.test(raw) ? raw : randomUUID();
}

export function traceIdOf(res: unknown): string {
  const id = (res as { locals?: { traceId?: unknown } } | undefined)?.locals
    ?.traceId;
  return typeof id === "string" ? id : randomUUID();
}

export const requestContext: RequestHandler = (req, res, next) => {
  const traceId = resolveTraceId(req.get("x-request-id"));
  res.locals.traceId = traceId;
  res.setHeader("X-Request-Id", traceId);

  const startedAt = performance.now();
  let done = false;
  const finish = (): void => {
    if (done) return;
    done = true;
    observeHttp({
      method: req.method,
      url: req.originalUrl,
      status: res.statusCode,
      seconds: (performance.now() - startedAt) / 1000,
    });
  };
  res.once("finish", finish);
  res.once("close", finish);
  next();
};
