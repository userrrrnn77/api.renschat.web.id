// src/services/chat/summarizer.ts

import { Types } from "mongoose";
import { chat } from "../llm/nvidiaClient.js";
import { mapReasoning } from "../llm/reasoningMap.js";
import { env, SUMMARY_MODEL } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { SessionModel } from "../../models/Session.js";
import { MessageModel } from "../../models/Message.js";
import { SummaryJobModel } from "../../models/SummaryJob.js";
import { blocksToText, estimateTokens } from "./contextBuilder.js";

const MAX_MSG_CHARS = 2000;
const MAX_BATCH_TOKENS = 8000;
const SUMMARIZE_TIMEOUT_MS = 180_000;
const SUMMARY_MAX_OUTPUT_TOKENS = 8000;
// Phase 1 — batas baca per run. Sesi 5.000 pesan diproses bertahap
// lewat checkpoint `summaryUpToMessageId`; setiap run hanya memuat
// sepotong pesan tertua yang belum diringkas.
const MAX_SUMMARY_ROWS = 500;
const SUMMARY_COUNT_TRIGGER = 100;
const lock = new Set<string>();

interface SummaryItem {
  id: Types.ObjectId;
  role: "user" | "assistant";
  text: string;
  t: number;
}

export async function maybeSummarize(sessionId: Types.ObjectId): Promise<void> {
  if (env.WORKER_ENABLED) {
    try {
      await SummaryJobModel.updateOne(
        { sessionId, status: { $in: ["queued", "running"] } },
        {
          $setOnInsert: {
            sessionId,
            status: "queued",
            attempts: 0,
            maxAttempts: env.WORKER_MAX_ATTEMPTS,
            queuedAt: new Date(),
          },
        },
        { upsert: true },
      );
    } catch (err) {
      logger.debug(
        { err, sessionId: sessionId.toString() },
        "summarize: enqueue ignored (duplicate)",
      );
    }
    return;
  }
  const key = sessionId.toString();
  if (lock.has(key)) {
    logger.debug({ sessionId: key }, "summarize: skipped (locked)");
    return;
  }
  lock.add(key);
  try {
    await doSummarize(sessionId);
  } catch (err) {
    logger.warn({ err, sessionId: key }, "summarize failed");
  } finally {
    lock.delete(key);
  }
}

export async function runSummaryForSession(
  sessionId: Types.ObjectId,
): Promise<void> {
  await doSummarize(sessionId);
}

async function callFastSummary(
  prompt: string,
  sessionId: string,
): Promise<string | null> {
  const t0 = Date.now();
  const extra = mapReasoning("nvidia", SUMMARY_MODEL, "off");
  const res = await chat(
    {
      model: SUMMARY_MODEL,
      messages: [{ role: "user", content: prompt }],
      temperature: 0.2,
      max_tokens: SUMMARY_MAX_OUTPUT_TOKENS,
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
    },
    undefined,
    SUMMARIZE_TIMEOUT_MS,
  );
  const elapsedMs = Date.now() - t0;

  const msg = res.choices[0]?.message;
  const content = (msg?.content ?? "").trim();
  const reasoning = (msg?.reasoning_content ?? "").trim();

  logger.debug(
    {
      sessionId,
      model: SUMMARY_MODEL,
      elapsedMs,
      contentLen: content.length,
      reasoningLen: reasoning.length,
      finishReason: res.choices[0]?.finish_reason ?? null,
    },
    "summarize: model response",
  );

  // Reasoning bukan jawaban. Kalau content kosong, batch ini gagal —
  // model menghabiskan budget token untuk proses berpikir tanpa
  // pernah menulis output. Jangan simpan reasoning ke summary.
  if (!content) {
    return null;
  }
  return content;
}

function buildPrompt(prevSummary: string, items: SummaryItem[]): string {
  const body = items
    .map((x) => `${x.role}: ${x.text.slice(0, MAX_MSG_CHARS)}`)
    .join("\n\n");
  return `Kamu merangkum percakapan. Jawab LANGSUNG dengan ringkasan markdown, tanpa penjelasan proses berpikir.

Gabungkan ringkasan lama dengan pesan-pesan baru di bawah ini menjadi satu ringkasan markdown (~1500 token, bahasa mengikuti percakapan). Wajib ada bagian: Tujuan user, Keputusan, Constraint, Entitas penting, Tugas terbuka, File penting (nama + fileId), Preferensi. Tambahkan 1 kalimat "Gaya bahasa user" (formalitas, sapaan, bahasa) agar gaya tetap terbawa. Jangan menghilangkan info penting dari ringkasan lama.

${prevSummary ? `Ringkasan lama:\n${prevSummary}\n\n` : ""}Pesan yang diringkas:
${body}`;
}

function splitIntoBatches(items: SummaryItem[]): SummaryItem[][] {
  const batches: SummaryItem[][] = [];
  let current: SummaryItem[] = [];
  let currentTokens = 0;
  for (const item of items) {
    const effective = Math.min(item.t, Math.ceil(MAX_MSG_CHARS / 3.5));
    if (current.length > 0 && currentTokens + effective > MAX_BATCH_TOKENS) {
      batches.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(item);
    currentTokens += effective;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

async function doSummarize(sessionId: Types.ObjectId): Promise<void> {
  const sid = sessionId.toString();
  logger.debug({ sessionId: sid }, "summarize: start");

  const session = await SessionModel.findById(sessionId).lean();
  if (!session) {
    logger.warn({ sessionId: sid }, "summarize: session not found");
    return;
  }

  // Fast aggregate dulu: total row + total token tersimpan. Menghindari
  // memuat ribuan pesan hanya untuk memutuskan "di bawah budget".
  const stats = await MessageModel.aggregate<{
    _id: null;
    count: number;
    tokens: number;
  }>([
    {
      $match: {
        sessionId,
        summarized: { $ne: true },
        role: { $in: ["user", "assistant"] },
        status: { $in: ["done", "aborted"] },
      },
    },
    {
      $group: {
        _id: null,
        count: { $sum: 1 },
        tokens: { $sum: { $ifNull: ["$tokenEstimate", 0] } },
      },
    },
  ]);

  const totalCount = stats[0]?.count ?? 0;
  const storedTokens = stats[0]?.tokens ?? 0;

  if (totalCount === 0) {
    logger.debug({ sessionId: sid }, "summarize: no unsummarized messages");
    return;
  }

  const overBudget =
    storedTokens > env.HISTORY_TOKEN_BUDGET ||
    totalCount > SUMMARY_COUNT_TRIGGER;
  if (!overBudget) {
    logger.debug(
      { sessionId: sid, totalCount, storedTokens },
      "summarize: under budget, skip",
    );
    return;
  }

  // Bounded load: pesan tertua yang belum diringkas.
  const messages = await MessageModel.find({
    sessionId,
    summarized: { $ne: true },
    role: { $in: ["user", "assistant"] },
    status: { $in: ["done", "aborted"] },
  })
    .sort({ createdAt: 1, _id: 1 })
    .limit(MAX_SUMMARY_ROWS)
    .select({ _id: 1, role: 1, blocks: 1, tokenEstimate: 1 })
    .lean();

  if (messages.length === 0) {
    logger.debug({ sessionId: sid }, "summarize: no unsummarized messages");
    return;
  }

  let total = 0;
  const items: SummaryItem[] = [];
  for (const m of messages) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text = blocksToText(m.blocks);
    const t =
      typeof m.tokenEstimate === "number" && m.tokenEstimate > 0
        ? m.tokenEstimate
        : estimateTokens(text);
    total += t;
    items.push({ id: m._id, role: m.role, text, t });
  }

  logger.debug(
    {
      sessionId: sid,
      messageCount: items.length,
      totalTokens: total,
      loadedRows: messages.length,
      maxRows: MAX_SUMMARY_ROWS,
      budget: env.HISTORY_TOKEN_BUDGET,
    },
    "summarize: token scan",
  );

  const target = env.HISTORY_TOKEN_BUDGET * 0.5;
  let remaining = total;
  let cutIdx = -1;
  if (total > target) {
    for (let i = 0; i < items.length; i++) {
      if (remaining <= target) break;
      remaining -= items[i].t;
      cutIdx = i;
    }
  } else if (messages.length >= MAX_SUMMARY_ROWS) {
    // Batch bounded penuh tapi di bawah budget sendiri. Proses penuh
    // agar total unsummarized menurun bertahap, bukan berhenti.
    cutIdx = items.length - 1;
  }
  while (cutIdx >= 0 && items[cutIdx].role !== "assistant") cutIdx--;
  if (cutIdx < 0) {
    logger.warn({ sessionId: sid }, "summarize: no cut point");
    return;
  }

  const cut = items.slice(0, cutIdx + 1);
  const lastId = cut[cut.length - 1].id;
  const batches = splitIntoBatches(cut);

  logger.debug(
    {
      sessionId: sid,
      cutCount: cut.length,
      batchCount: batches.length,
      lastId: lastId.toString(),
    },
    "summarize: cut decided",
  );

  let prevSummary = session.summary ?? "";
  // Commit only after every selected batch contributed to the checkpoint.

  for (let b = 0; b < batches.length; b++) {
    const batch = batches[b];
    const prompt = buildPrompt(prevSummary, batch);
    logger.debug(
      {
        sessionId: sid,
        batch: b + 1,
        of: batches.length,
        promptChars: prompt.length,
        promptTokens: estimateTokens(prompt),
      },
      "summarize: calling MODEL_FAST",
    );

    let newSummary: string | null = null;
    try {
      newSummary = await callFastSummary(prompt, sid);
    } catch (err) {
      logger.warn(
        { err, sessionId: sid, batch: b + 1 },
        "summarize: batch failed",
      );
      return;
    }

    if (!newSummary) {
      logger.warn(
        { sessionId: sid, batch: b + 1 },
        "summarize: empty summary from Fast, checkpoint unchanged",
      );
      return;
    }

    prevSummary = newSummary;
  }

  const committed = await SessionModel.updateOne(
    {
      _id: sessionId,
      summaryUpToMessageId: session.summaryUpToMessageId ?? null,
      summary: session.summary ?? { $in: [null, ""] },
    },
    {
      $set: {
        summary: prevSummary,
        summaryUpToMessageId: lastId,
      },
    },
  );
  if (committed.matchedCount !== 1) return;
  await MessageModel.updateMany(
    { _id: { $in: cut.map((x) => x.id) } },
    { $set: { summarized: true } },
  );

  logger.info(
    {
      sessionId: sid,
      summarized: cut.length,
      batches: batches.length,
      summaryLen: prevSummary.length,
    },
    "rolling summary updated",
  );
}
