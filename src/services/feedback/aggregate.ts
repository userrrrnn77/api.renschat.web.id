// backend/src/services/feedback/aggregate.ts
/**
 * Phase 4 — agregat per (promptVersion, taskCategory). Fungsi murni:
 * menerima snapshot minimal dari controller agar bisa diuji tanpa DB.
 */
import type {
  FeedbackRating,
  IMessageFeedback,
} from "../../models/MessageFeedback.js";

export interface FeedbackRow {
  messageId: string;
  promptVersion?: string;
  taskCategory?: string;
  rating: FeedbackRating;
  regeneratedOriginal: boolean;
}

export interface AssistantMessageRow {
  messageId: string;
  promptVersion?: string;
}

export interface AggregateBucket {
  promptVersion: string;
  taskCategory: string;
  up: number;
  down: number;
  totalRated: number;
  regeneratedFromDown: number;
  totalAssistantMessages: number;
}

export interface AggregateResult {
  buckets: AggregateBucket[];
  totals: {
    up: number;
    down: number;
    totalRated: number;
    regeneratedFromDown: number;
    totalAssistantMessages: number;
  };
}

export function aggregateFeedback(input: {
  feedback: FeedbackRow[];
  assistantMessages: AssistantMessageRow[];
}): AggregateResult {
  const versionByMessage = new Map<string, string>();
  for (const row of input.assistantMessages) {
    versionByMessage.set(row.messageId, row.promptVersion ?? "unknown");
  }

  const denominatorByVersion = new Map<string, number>();
  for (const row of input.assistantMessages) {
    const v = row.promptVersion ?? "unknown";
    denominatorByVersion.set(v, (denominatorByVersion.get(v) ?? 0) + 1);
  }

  const buckets = new Map<
    string,
    {
      promptVersion: string;
      taskCategory: string;
      up: number;
      down: number;
      totalRated: number;
      regeneratedFromDown: number;
    }
  >();

  for (const fb of input.feedback) {
    const pv =
      fb.promptVersion ?? versionByMessage.get(fb.messageId) ?? "unknown";
    const tc = fb.taskCategory ?? "unknown";
    const key = pv + "\u0000" + tc;
    const b = buckets.get(key) ?? {
      promptVersion: pv,
      taskCategory: tc,
      up: 0,
      down: 0,
      totalRated: 0,
      regeneratedFromDown: 0,
    };
    b.totalRated += 1;
    if (fb.rating === "up") b.up += 1;
    if (fb.rating === "down") {
      b.down += 1;
      if (fb.regeneratedOriginal) b.regeneratedFromDown += 1;
    }
    buckets.set(key, b);
  }

  const out: AggregateBucket[] = [];
  for (const b of buckets.values()) {
    out.push({
      ...b,
      totalAssistantMessages: denominatorByVersion.get(b.promptVersion) ?? 0,
    });
  }
  out.sort((a, b) => {
    if (a.promptVersion !== b.promptVersion) {
      return a.promptVersion.localeCompare(b.promptVersion);
    }
    return a.taskCategory.localeCompare(b.taskCategory);
  });

  const totals = {
    up: 0,
    down: 0,
    totalRated: 0,
    regeneratedFromDown: 0,
    totalAssistantMessages: input.assistantMessages.length,
  };
  for (const b of out) {
    totals.up += b.up;
    totals.down += b.down;
    totals.totalRated += b.totalRated;
    totals.regeneratedFromDown += b.regeneratedFromDown;
  }

  return { buckets: out, totals };
}

export function sanitizeFeedbackForExport(row: IMessageFeedback) {
  // Tidak menyalin blocks, note dikembalikan apa adanya (user-provided).
  // Trace link menyertakan messageId yang menjadi runId di Phase 1.
  return {
    messageId: String(row.messageId),
    sessionId: String(row.sessionId),
    runId: row.runId,
    rating: row.rating,
    reason: row.reason ?? null,
    note: row.note ?? null,
    promptVersion: row.promptVersion ?? null,
    taskCategory: row.taskCategory ?? null,
    regeneratedOriginal: row.regeneratedOriginal,
    supersededBy: row.supersededBy ? String(row.supersededBy) : null,
    createdAt: row.createdAt.toISOString(),
    traceRef: `/api/sessions/${String(row.sessionId)}/turns/${row.runId}`,
  };
}
