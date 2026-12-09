// src/services/chat/attachmentToolBudget.ts

import type { ToolResult } from "../tools/registry.js";

export type AttachmentToolName = "search_attachment" | "read_attachment";

const ATTACHMENT_TOOLS: ReadonlySet<string> = new Set([
  "search_attachment",
  "read_attachment",
]);

export function isAttachmentEvidenceTool(
  name: string,
): name is AttachmentToolName {
  return ATTACHMENT_TOOLS.has(name);
}

export type AttachmentOutcome = "ok-hits" | "ok-empty" | "failed" | "invalid";

export type AttachmentProposalReason =
  | "dispatched"
  | "repeat-no-progress"
  | "budget-exhausted"
  | "invalid-args-repeat";

export interface AttachmentProposalRecord {
  signature: string;
  toolName: AttachmentToolName;
  dispatched: boolean;
  reason: AttachmentProposalReason;
}

interface CallRecord {
  signature: string;
  attempts: number;
  lastOutcome: AttachmentOutcome;
}

export interface AttachmentToolBudgetOptions {
  /** Batas total dispatch tool evidence lampiran per turn. */
  maxDispatched?: number;
  /** Default retry untuk kegagalan sementara sebelum dianggap "stuck". */
  maxFailedAttempts?: number;
}

interface RecordInput {
  toolName: AttachmentToolName;
  args: Record<string, unknown>;
  result: ToolResult;
}

const SIGNATURE_VERSION = 1;

function normalizeQuery(q: string): string {
  return q.trim().toLowerCase().replace(/\s+/g, " ");
}

function pickNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

interface ParsedSearchHit {
  idx?: number;
  fileId?: string;
}

interface ParsedPayload {
  hits?: ParsedSearchHit[];
  offset?: number;
  returned?: number;
  fileId?: string;
}

function extractErrorCode(content: string): string | undefined {
  try {
    const parsed = JSON.parse(content) as { error?: unknown };
    return typeof parsed.error === "string" ? parsed.error : undefined;
  } catch {
    return undefined;
  }
}

const NON_RETRYABLE_ACCESS: ReadonlySet<string> = new Set([
  "INVALID_ID",
  "NOT_FOUND",
  "FORBIDDEN",
  "UNAUTHORIZED",
  "NOT_READY",
  "NOT_IMAGE",
  "NO_TEXT",
]);

/**
 * Tracker per-turn untuk tool evidence lampiran.
 *
 * Tidak menyimpan query mentah, isi chunk, atau argumen verbose — hanya:
 * - signature stabil hasil normalisasi (file/scope, query, limit,
 *   chunkIndex, offset, maxChars),
 * - jumlah attempt per signature,
 * - outcome terakhir per signature,
 * - set bukti yang pernah dilihat (fileId + idx / jendela baca).
 *
 * Prioritas keputusan sebelum dispatch:
 * 1. Budget total habis → block.
 * 2. Signature invalid (INVALID_ID/NOT_FOUND/akses ditolak) pernah
 *    gagal → block tanpa mencoba ulang argumen yang sama.
 * 3. Signature `ok-empty` sebelumnya → tidak menambah bukti, block.
 * 4. Signature `ok-hits` sebelumnya → tidak perlu diulang, block.
 * 5. Signature `failed` sudah `attempts >= maxFailedAttempts` → block.
 * 6. Selain itu → dispatch.
 */
export class AttachmentToolBudget {
  private readonly callsBySignature = new Map<string, CallRecord>();
  private readonly seenEvidence = new Set<string>();
  private dispatched = 0;
  private readonly maxDispatched: number;
  private readonly maxFailedAttempts: number;

  constructor(opts: AttachmentToolBudgetOptions = {}) {
    this.maxDispatched = opts.maxDispatched ?? 4;
    this.maxFailedAttempts = opts.maxFailedAttempts ?? 2;
  }

  signatureFor(
    toolName: AttachmentToolName,
    args: Record<string, unknown>,
  ): string {
    if (toolName === "search_attachment") {
      const fileId =
        typeof args.fileId === "string" && args.fileId.length > 0
          ? args.fileId
          : "*";
      const query =
        typeof args.query === "string" ? normalizeQuery(args.query) : "";
      const limit = pickNumber(args.limit, 5);
      return `${SIGNATURE_VERSION}|search|${fileId}|${query}|${limit}`;
    }
    const fileId = typeof args.fileId === "string" ? args.fileId : "";
    const chunkIndex = Number.isInteger(args.chunkIndex)
      ? String(args.chunkIndex)
      : "-";
    const offset = pickNumber(args.offset, 0);
    const maxChars = pickNumber(args.maxChars, 8000);
    return `${SIGNATURE_VERSION}|read|${fileId}|${chunkIndex}|${offset}|${maxChars}`;
  }

  shouldDispatch(
    toolName: AttachmentToolName,
    args: Record<string, unknown>,
  ): AttachmentProposalRecord {
    const signature = this.signatureFor(toolName, args);

    if (this.dispatched >= this.maxDispatched) {
      return {
        signature,
        toolName,
        dispatched: false,
        reason: "budget-exhausted",
      };
    }

    const existing = this.callsBySignature.get(signature);
    if (existing) {
      if (existing.lastOutcome === "invalid") {
        return {
          signature,
          toolName,
          dispatched: false,
          reason: "invalid-args-repeat",
        };
      }
      if (
        existing.lastOutcome === "ok-empty" ||
        existing.lastOutcome === "ok-hits"
      ) {
        return {
          signature,
          toolName,
          dispatched: false,
          reason: "repeat-no-progress",
        };
      }
      if (
        existing.lastOutcome === "failed" &&
        existing.attempts >= this.maxFailedAttempts
      ) {
        return {
          signature,
          toolName,
          dispatched: false,
          reason: "repeat-no-progress",
        };
      }
    }

    return { signature, toolName, dispatched: true, reason: "dispatched" };
  }

  record(input: RecordInput): AttachmentOutcome {
    this.dispatched += 1;
    const signature = this.signatureFor(input.toolName, input.args);
    const outcome = this.classifyOutcome(input);

    const existing = this.callsBySignature.get(signature);
    if (existing) {
      existing.attempts += 1;
      existing.lastOutcome = outcome;
    } else {
      this.callsBySignature.set(signature, {
        signature,
        attempts: 1,
        lastOutcome: outcome,
      });
    }
    return outcome;
  }

  /** Snapshot debug per turn — angka & outcome; tanpa query mentah. */
  snapshot(): {
    dispatched: number;
    distinctSignatures: number;
    seenEvidenceCount: number;
  } {
    return {
      dispatched: this.dispatched,
      distinctSignatures: this.callsBySignature.size,
      seenEvidenceCount: this.seenEvidence.size,
    };
  }

  private classifyOutcome(input: RecordInput): AttachmentOutcome {
    const { toolName, args, result } = input;
    if (!result.ok) {
      const code = result.errorCode ?? extractErrorCode(result.content);
      if (code && NON_RETRYABLE_ACCESS.has(code)) return "invalid";
      return "failed";
    }

    let parsed: ParsedPayload;
    try {
      parsed = JSON.parse(result.content) as ParsedPayload;
    } catch {
      return "ok-empty";
    }

    if (toolName === "search_attachment") {
      const hits = parsed.hits ?? [];
      if (hits.length === 0) return "ok-empty";
      let newEvidence = false;
      for (const hit of hits) {
        if (typeof hit.idx !== "number") continue;
        const fileId = String(hit.fileId ?? args.fileId ?? "*");
        const key = `search|${fileId}|${hit.idx}`;
        if (!this.seenEvidence.has(key)) {
          this.seenEvidence.add(key);
          newEvidence = true;
        }
      }
      return newEvidence ? "ok-hits" : "ok-empty";
    }

    const fileId =
      typeof args.fileId === "string"
        ? args.fileId
        : String(parsed.fileId ?? "");
    const returned = typeof parsed.returned === "number" ? parsed.returned : 0;
    if (returned <= 0) return "ok-empty";
    const offset = pickNumber(args.offset, 0);
    const chunkIndex = Number.isInteger(args.chunkIndex)
      ? String(args.chunkIndex)
      : "-";
    const key = `read|${fileId}|${chunkIndex}|${offset}`;
    if (this.seenEvidence.has(key)) return "ok-empty";
    this.seenEvidence.add(key);
    return "ok-hits";
  }
}
