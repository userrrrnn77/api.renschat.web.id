// src/services/chat/agentLoop.ts

import { Types } from "mongoose";
import {
  type ChatMessage,
  type Usage,
  type ToolDefinition,
  UpstreamError,
} from "../llm/nvidiaClient.js";
import { FenceParser } from "../llm/fenceParser.js";
import type { Block } from "../blocks/schemas.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { BlockEmitter } from "./blockEmitter.js";
import { sanitizeFinalText } from "./responseSanitizer.js";
import {
  PublicStreamGate,
  type PublicGateFinishReason,
} from "./publicStreamGate.js";
import type { ClarificationQuestion } from "../orchestrator/clarification.js";
import {
  ClarificationTimeoutError,
  ClarificationAbortedError,
} from "../orchestrator/clarificationStore.js";
import {
  getTool,
  errorResult,
  listToolNames,
  type ToolContext,
  type ToolResult,
  type ToolDef,
} from "../tools/registry.js";
import {
  checkToolCallPermission,
  inspectToolResultForAgent,
} from "./toolResultInspect.js";
import type { GenerationPlan } from "../generation/plan.js";
import { getProvider, type ReasoningEffort } from "../llm/provider.js";
import { classifyProviderError } from "../llm/errorClassify.js";
import { createThinkingForwarder } from "./thinkingStream.js";
import { makePublicLineFilter } from "./publicProse.js";
import type { FileAction } from "./fileIntent.js";
import { ZodError } from "zod";
import { plannedName } from "./filePlan.js";

export interface AgentCallbacks {
  onToolStart: (callId: string, name: string) => void;
  onToolEnd: (
    callId: string,
    ok: boolean,
    summary: string,
    errorCode?: string,
  ) => void;
}

/**
 * Override sisi server untuk turn file. Dipakai Fase 2 agar:
 * - present_files selalu memakai ID dari resolver follow-up,
 * - create_file / generate_pdf memakai nama yang sudah disepakati,
 * sehingga "kirim ulang file itu" tidak menebak ID baru.
 */
export interface FileActionOverride {
  presentFileIds?: string[];
  suggestedName?: string;
}

export interface AgentInput {
  messages: ChatMessage[];
  tools: ToolDefinition[];
  userId: Types.ObjectId;
  sessionId: Types.ObjectId;
  messageId: Types.ObjectId;
  model: string;
  reasoning: ReasoningEffort;
  maxTokens: number;
  emitter: BlockEmitter;
  sseSend: (event: string, data: unknown) => void;
  callbacks: AgentCallbacks;
  signal: AbortSignal;
  /** Allowlist tool media untuk turn ini (tool non-media selalu boleh, §8.5). */
  allowedTools: ReadonlySet<string>;
  /** Phase 1: tool media yang wajib dipanggil pada iterasi pertama. */
  requiredMediaTool?: "generate_image";
  /** Plan generation turn ini; diteruskan ke ToolContext. */
  generation: GenerationPlan;
  resolveMediaAspect?: (
    kind: "image" | "video",
  ) => Promise<"1:1" | "16:9" | "9:16">;
  askClarification?: (q: ClarificationQuestion) => Promise<string[]>;
  fileAction?: FileAction;
  requestedFileNames?: string[];
  terminalIntent?: string;
  fileActionOverride?: FileActionOverride;
  /** Phase 3: allowlist source ids (w1, w2, …) for inline web citations. */
  webCitationIds?: ReadonlySet<string>;
}

export interface AgentResult {
  blocks: Block[];
  toolCalls: Array<{ id: string; name: string; argsJson: string }>;
  usage?: Usage;
  aborted: boolean;
  truncated: boolean;
  error?: string;
  /** Kode error publik (PROVIDER_ERROR, RATE_LIMITED, dst). */
  errorCode?: string;
  endTurnByChoices: boolean;
}
interface PartialToolCall {
  id?: string;
  name?: string;
  args: string;
}

const MAX_ITER = env.MAX_TOOL_ITERATIONS;
const MAX_ARG_REPAIR = 2;
const CHARS_PER_TOKEN_ESTIMATE = 4;
const SYNTHESIS_RESERVE_TOKENS = 1024;
const INSPECT_FAILED_NOTE =
  "Pembacaan ulang gambar dengan inspect_image belum berhasil. Jangan mengklaim sudah memeriksa gambar dengan alat. Sebutkan bagian yang belum terbaca, minta user bagian itu satu kali (crop area soal atau ketik opsi yang hilang), dan jangan memilih huruf secara spekulatif.";

function accumulate(
  acc: Map<number, PartialToolCall>,
  list: Array<{
    index: number;
    id?: string;
    type?: "function";
    function?: { name?: string; arguments?: string };
  }>,
): void {
  for (const tc of list) {
    const cur = acc.get(tc.index) ?? { args: "" };
    if (tc.id) cur.id = tc.id;
    if (tc.function?.name) cur.name = tc.function.name;
    if (tc.function?.arguments) cur.args += tc.function.arguments;
    acc.set(tc.index, cur);
  }
}

function finalize(
  acc: Map<number, PartialToolCall>,
): Array<{ id: string; name: string; args: string }> {
  const out: Array<{ id: string; name: string; args: string }> = [];
  for (const [, v] of [...acc.entries()].sort((a, b) => a[0] - b[0])) {
    if (!v.id || !v.name) continue;
    out.push({ id: v.id, name: v.name, args: v.args });
  }
  return out;
}

class CitationMarkerFilter {
  private buffer = "";

  constructor(private readonly validIds: ReadonlySet<string>) {}

  push(delta: string): string {
    this.buffer += delta;
    let out = "";
    let i = 0;
    while (i < this.buffer.length) {
      const idx = this.buffer.indexOf("[", i);
      if (idx === -1) {
        out += this.buffer.slice(i);
        i = this.buffer.length;
        break;
      }
      out += this.buffer.slice(i, idx);
      const rest = this.buffer.slice(idx);
      if (/^\[(?:w\d*)?$/.test(rest)) break;
      const m = /^\[(w\d+)\]/.exec(rest);
      if (!m) {
        out += "[";
        i = idx + 1;
        continue;
      }
      if (this.validIds.has(m[1])) out += m[0];
      i = idx + m[0].length;
    }
    this.buffer = this.buffer.slice(i);
    return out;
  }

  flush(): string {
    const out = this.buffer;
    this.buffer = "";
    return out;
  }
}

async function executeWithRepair(
  tool: ToolDef,
  argsStr: string,
  ctx: ToolContext,
  fileAction?: FileAction,
  resolveMediaAspect?: AgentInput["resolveMediaAspect"],
  fileActionOverride?: FileActionOverride,
): Promise<ToolResult> {
  // Tidak ada retry args yang sama: kalau tool.run side-effect (R2/DB)
  // sukses tapi langkah berikutnya gagal, retry bikin orphan. Model
  // yang akan retry di iterasi berikut via loop utama.
  let parsed: unknown;
  try {
    parsed = JSON.parse(argsStr || "{}");
  } catch (e) {
    return errorResult(
      "INVALID_JSON",
      `Args bukan JSON valid: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  try {
    if (
      (fileAction === "create_file" || fileAction === "generate_pdf") &&
      tool.name === fileAction &&
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      const merged: Record<string, unknown> = {
        ...(parsed as Record<string, unknown>),
        present: true,
      };
      if (
        fileActionOverride?.suggestedName &&
        (typeof merged.name !== "string" || merged.name.length === 0)
      ) {
        merged.name = fileActionOverride.suggestedName;
      }
      return await tool.run(merged, ctx);
    }

    // Fase 2: present_files dipaksa memakai ID dari resolver follow-up
    // supaya "kirim ulang file itu" tidak menebak ID baru dan versi tetap.
    if (
      fileAction === "present_files" &&
      tool.name === "present_files" &&
      fileActionOverride?.presentFileIds?.length
    ) {
      const baseArgs =
        parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      return await tool.run(
        { ...baseArgs, fileIds: fileActionOverride.presentFileIds },
        ctx,
      );
    }

    if (tool.kind === "media") {
      if (
        !resolveMediaAspect ||
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed)
      ) {
        return errorResult(
          "INVALID_ARGS",
          "Tidak dapat menentukan format media.",
        );
      }

      const kind = tool.name === "generate_image" ? "image" : "video";
      const aspect = await resolveMediaAspect(kind);

      if (ctx.abortSignal.aborted) {
        throw new ClarificationAbortedError();
      }

      return await tool.run({ ...parsed, aspect_ratio: aspect }, ctx);
    }

    return await tool.run(parsed, ctx);
  } catch (err) {
    // Error klarifikasi harus propagate ke agentLoop (bukan diubah jadi
    // tool error) — agar turn bisa diakhiri / di-abort dengan benar.
    if (
      err instanceof ClarificationTimeoutError ||
      err instanceof ClarificationAbortedError
    ) {
      throw err;
    }
    if (ctx.abortSignal.aborted) throw new ClarificationAbortedError();
    if (err instanceof ZodError) {
      return errorResult(
        "INVALID_ARGS",
        "Parameter tidak sesuai dengan format tindakan.",
      );
    }
    // Errors after dispatch may follow a successful external side effect.
    // End the turn instead of asking the model to repeat the write.
    if (
      tool.kind === "media" ||
      tool.kind === "file" ||
      tool.kind === "command"
    )
      throw err;
    return errorResult("TOOL_EXECUTION_FAILED", "Tindakan belum berhasil.");
  }
}

function commandFailureCode(code: string | undefined): string {
  switch (code) {
    case "INVALID_ARGS":
    case "INVALID_JSON":
    case "INVALID_EXPRESSION":
      return "COMMAND_INVALID_INPUT";
    case "TIMEOUT":
      return "COMMAND_TIMEOUT";
    case "ABORTED":
      return "COMMAND_ABORTED";
    case "RATE_LIMIT":
      return "COMMAND_RATE_LIMIT";
    case "COMMAND_NOT_ALLOWED":
      return "COMMAND_NOT_ALLOWED";
    default:
      return "COMMAND_FAILED";
  }
}

export async function runAgent(input: AgentInput): Promise<AgentResult> {
  const deadline = AbortSignal.timeout(env.TURN_AGENT_TIMEOUT_MS);
  const signal = AbortSignal.any([input.signal, deadline]);
  const result = await executeAgentLoop({ ...input, signal }).catch(
    (err: unknown) => {
      if (!deadline.aborted || input.signal.aborted) throw err;
      return {
        blocks: input.emitter.blocks,
        toolCalls: [],
        aborted: false,
        truncated: true,
        endTurnByChoices: false,
        errorCode: "JOB_TIMEOUT",
        error:
          "Waktu pemrosesan habis. Hasil yang sudah tersedia tetap ditampilkan.",
      } satisfies AgentResult;
    },
  );
  if (deadline.aborted && !input.signal.aborted) {
    return {
      ...result,
      aborted: false,
      truncated: true,
      errorCode: "JOB_TIMEOUT",
      error:
        "Waktu pemrosesan habis. Hasil yang sudah tersedia tetap ditampilkan.",
    };
  }
  return result;
}

async function executeAgentLoop(input: AgentInput): Promise<AgentResult> {
  let remainingOutput = env.TURN_OUTPUT_TOKEN_BUDGET;
  const pendingFiles = new Set(input.requestedFileNames ?? []);
  const hasFilePlan = pendingFiles.size > 0;
  // Fase 2: satu inspect_image per fileId per turn, untuk menghindari
  // agent loop mengulang pembacaan yang sama saat model ragu.
  const inspectedFileIds = new Set<string>();
  const emitter = input.emitter;
  const accumulatedToolCalls: Array<{
    id: string;
    name: string;
    argsJson: string;
  }> = [];
  let usage: Usage | undefined;
  let aborted = false;
  let error: string | undefined;
  let errorCode: string | undefined;
  let truncated = false;
  let endTurnByChoices = false;
  let natural = false;
  let hadSuccessfulTool = false;
  let forcedSynthesis = false;
  // Phase 5 — first-public-token latency measurement (across iterations).
  const turnStartedAt = performance.now();
  let turnFirstApprovedLogged = false;

  const workingMessages: ChatMessage[] = [...input.messages];
  let currentTools = input.fileAction
    ? input.tools.filter((tool) => tool.function.name === input.fileAction)
    : input.tools;

  const fileBlockCountAtStart = emitter.blocks.filter(
    (block) => block.type === "file",
  ).length;

  const provider = getProvider();

  agentIterations: for (let iter = 0; iter < MAX_ITER; iter++) {
    if (remainingOutput <= 0) {
      truncated = true;
      emitter.emitAtomic({
        type: "text",
        markdown:
          "Batas token giliran ini tercapai. Hasil yang sudah tersedia ditampilkan.",
      });
      break;
    }

    if (hasFilePlan) {
      workingMessages.push({
        role: "system",
        content:
          "Create the remaining requested files. Each name may be written once: " +
          JSON.stringify([...pendingFiles]),
      });
    }

    const iterationLimit = Math.min(input.maxTokens, remainingOutput);
    let reportedCompletion: number | undefined;

    if (
      !forcedSynthesis &&
      !input.fileAction &&
      !input.terminalIntent &&
      iter > 0 &&
      hadSuccessfulTool
    ) {
      const lastIter = iter + 1 >= MAX_ITER;
      const lowBudget =
        remainingOutput <= SYNTHESIS_RESERVE_TOKENS + input.maxTokens;
      if (lastIter || lowBudget) {
        forcedSynthesis = true;
        currentTools = [];
        workingMessages.push({
          role: "system",
          content:
            "You have gathered enough information. Provide your final answer now without calling any tools. If you cannot fully answer, explain what you found and what is still missing.",
        });
      }
    }

    const terminalFirstStep = iter === 0 && Boolean(input.terminalIntent);
    const forceMediaTool =
      iter === 0 &&
      input.requiredMediaTool !== undefined &&
      !hadSuccessfulTool &&
      !input.fileAction &&
      currentTools.some((t) => t.function.name === input.requiredMediaTool);
    const requiredTool =
      input.fileAction ??
      (terminalFirstStep ? "run_command" : undefined) ??
      (forceMediaTool ? input.requiredMediaTool : undefined);
    if (input.signal.aborted) {
      aborted = true;
      break;
    }

    const publicLine = makePublicLineFilter(listToolNames());

    let inText = false;
    let textStarted = false;
    let pendingLine = "";
    let visibleText = "";

    // Fase 2: turn file tidak boleh mengirim teks konfirmasi lebih dulu
    // daripada blok file. Buffer teks sampai blok file muncul.
    const suppressFilePreamble =
      input.fileAction === "present_files" ||
      input.fileAction === "create_file" ||
      input.fileAction === "generate_pdf";
    const suppressMediaPreamble =
      forceMediaTool &&
      !emitter.blocks.some((b) => b.type === "image" || b.type === "video");
    let preambleBuffer = "";

    function publishLine(index: number, raw: string) {
      const cleaned = publicLine(raw);
      if (!cleaned) return;

      // Fase 2: buffer teks selama turn file sampai minimal satu blok
      // file muncul. Kalau tool sukses, buffer dibuang; kalau model hanya
      // memberi teks tanpa tool, buffer di-flush sebagai jawaban aktual.
      if (
        suppressFilePreamble &&
        !emitter.blocks.some((b) => b.type === "file")
      ) {
        preambleBuffer += cleaned;
        return;
      }

      // Phase 1: saat tool gambar dipaksa, tahan teks model sampai blok
      // image hasil eksekusi muncul. Ini mencegah klaim palsu "Jadi"
      // atau marker [image: ...] lama bocor ke SSE/penyimpanan.
      if (suppressMediaPreamble) {
        preambleBuffer += cleaned;
        return;
      }

      // Simpan whitespace antarbait, tapi jangan buka bubble untuk baris kosong.
      if (!textStarted && !cleaned.trim()) return;

      if (!textStarted) {
        emitter.start({ type: "text", markdown: "" });
        textStarted = true;
      }

      visibleText += cleaned;
      emitter.delta(index, cleaned);
    }

    const citationFilter = input.webCitationIds
      ? new CitationMarkerFilter(input.webCitationIds)
      : null;

    const parser = new FenceParser({
      start: (_index, block) => {
        inText = block.type === "text";

        if (inText) {
          textStarted = false;
          pendingLine = "";
          visibleText = "";
        } else {
          emitter.start(block);
        }
      },

      delta: (index, delta) => {
        if (!inText) {
          emitter.delta(index, delta);
          return;
        }

        const filtered = citationFilter ? citationFilter.push(delta) : delta;
        if (!filtered) return;
        const lines = (pendingLine + filtered).split("\n");
        pendingLine = lines.pop() ?? "";

        for (const line of lines) {
          publishLine(index, `${line}\n`);
        }
      },

      end: (index, block) => {
        if (block.type !== "text") {
          emitter.end(index, block);
          return;
        }

        if (citationFilter) {
          const tail = citationFilter.flush();
          if (tail) {
            const lines = (pendingLine + tail).split("\n");
            pendingLine = lines.pop() ?? "";
            for (const line of lines) {
              publishLine(index, `${line}\n`);
            }
          }
        }

        if (pendingLine) publishLine(index, pendingLine);

        if (textStarted) {
          emitter.end(index, {
            type: "text",
            markdown: sanitizeFinalText(visibleText),
          });
        }

        inText = false;
        pendingLine = "";
      },
    });

    const toolCallAcc = new Map<number, PartialToolCall>();
    const thinking = createThinkingForwarder(input.sseSend, {
      enabled: env.SHOW_REASONING,
    });

    let iterError: string | undefined;
    let iterErrorCode: string | undefined;
    let iterContent = "";
    let iterOutputChars = 0;
    let firstContentOrToolSeen = false;
    let iterFinishReason: string | null = null;

    // Phase 5 — gate is the single decision point for public text before
    // SSE emit and before persistence. onEmit feeds the FenceParser; the
    // parser drives emitter.delta + visibleText, so rejected content
    // never reaches either path.
    const gate = new PublicStreamGate((chunk) => {
      parser.feed(chunk);
      iterContent += chunk;
    });

    try {
      const stream = provider.streamCompletion({
        model: input.model,
        messages: workingMessages,
        ...(currentTools.length > 0
          ? {
              tools: currentTools,
              toolChoice: requiredTool
                ? {
                    type: "function" as const,
                    function: { name: requiredTool },
                  }
                : ("auto" as const),
            }
          : {}),
        maxTokens: iterationLimit,
        reasoning: input.reasoning,
        signal: input.signal,
      });

      for await (const chunk of stream) {
        if (input.signal.aborted) {
          aborted = true;
          break;
        }

        if (chunk.thinking) {
          iterOutputChars += chunk.thinking.length;
        }
        if (chunk.content) {
          iterOutputChars += chunk.content.length;
        }
        if (chunk.toolCalls) {
          for (const tc of chunk.toolCalls) {
            if (tc.function?.name) iterOutputChars += tc.function.name.length;
            if (tc.function?.arguments)
              iterOutputChars += tc.function.arguments.length;
          }
        }

        if (chunk.thinking && !input.fileAction && !firstContentOrToolSeen) {
          thinking.push(chunk.thinking);
        }

        if (chunk.content && !requiredTool) {
          if (!firstContentOrToolSeen) {
            firstContentOrToolSeen = true;
            thinking.end();
          }
          gate.push(chunk.content);
        }

        if (chunk.toolCalls) {
          if (!firstContentOrToolSeen) {
            firstContentOrToolSeen = true;
            thinking.end();
          }
          accumulate(toolCallAcc, chunk.toolCalls);
        }

        if (chunk.usage) {
          usage = chunk.usage;
          if (chunk.usage.completion_tokens !== undefined)
            reportedCompletion = chunk.usage.completion_tokens;
        }

        if (chunk.finishReason) iterFinishReason = chunk.finishReason;
      }
    } catch (err) {
      if (input.signal.aborted) aborted = true;
      else {
        logger.error(
          {
            err,
            sessionId: input.sessionId.toString(),
            iteration: iter,
          },
          "agent loop stream error",
        );
        const classified = classifyProviderError(err);
        iterError = classified.message;
        iterErrorCode = classified.code;
      }
    }

    thinking.end();

    // Phase 5 — finalize the gate with the actual outcome. All reasons
    // drain through the sanitizer; the sanitizer drops any partial-tag
    // tail. `reason` only affects logging.
    const finishReason: PublicGateFinishReason = aborted
      ? "abort"
      : iterError
        ? "error"
        : "done";
    gate.finalize(finishReason);
    parser.finish();

    // Log the first-public-token latency once per turn.
    if (!turnFirstApprovedLogged) {
      const stats = gate.stats();
      if (stats.firstApprovedLatencyMs !== null) {
        turnFirstApprovedLogged = true;
        logger.info(
          {
            metric: "public.first_token.v1",
            runId: String(input.messageId),
            iteration: iter,
            turnLatencyMs: Math.round(performance.now() - turnStartedAt),
            gateFirstChunkLatencyMs: stats.firstChunkLatencyMs,
            gateFirstApprovedLatencyMs: stats.firstApprovedLatencyMs,
            gateOverheadMs: stats.gateOverheadMs,
            decisionsCount: stats.decisionsCount,
            approvedChars: stats.totalApproved,
          },
          "first public token",
        );
      }
    }

    // Fase 2: putuskan nasib teks pembuka pada turn file.
    // - Ada tool call → buang (blok file akan keluar saat tool.run).
    // - Tidak ada tool call → flush sebagai jawaban aktual model
    //   (mis. "file belum tersedia"), lalu alur error FILE_ACTION_INCOMPLETE
    //   yang sudah ada akan menambahkan pesan hasil.
    if (suppressFilePreamble && preambleBuffer) {
      if (finalize(toolCallAcc).length === 0) {
        emitter.emitAtomic({
          type: "text",
          markdown: sanitizeFinalText(preambleBuffer),
        });
      }
      preambleBuffer = "";
    }

    // Phase 1: saat tool gambar dipaksa, buang teks pembuka model —
    // baik ketika tool sukses (teks hanya basa-basi) maupun ketika
    // model gagal memanggil tool (teks bisa berisi klaim palsu).
    if (suppressMediaPreamble && preambleBuffer) {
      preambleBuffer = "";
    }

    const reportedTokensValid =
      reportedCompletion !== undefined &&
      Number.isFinite(reportedCompletion) &&
      reportedCompletion >= 0;
    let consumedTokens: number;
    let estimatedCompletionTokens: number | null = null;
    if (reportedTokensValid) {
      consumedTokens = Math.ceil(reportedCompletion as number);
    } else {
      estimatedCompletionTokens = Math.min(
        iterationLimit,
        Math.max(1, Math.ceil(iterOutputChars / CHARS_PER_TOKEN_ESTIMATE)),
      );
      consumedTokens = estimatedCompletionTokens;
    }

    logger.debug(
      {
        iter,
        stopReason: iterFinishReason,
        reportedCompletionTokens: reportedTokensValid ? consumedTokens : null,
        estimatedCompletionTokens,
        consumedTokens,
        remainingOutputBefore: remainingOutput,
        remainingOutputAfter: remainingOutput - consumedTokens,
        callsCount: finalize(toolCallAcc).length,
        contentLen: iterContent.length,
      },
      "[diag] iteration end",
    );

    if (aborted) break;
    if (iterError) {
      error = iterError;
      errorCode = iterErrorCode ?? "STREAM_ERROR";
      break;
    }

    remainingOutput -= consumedTokens;

    const calls = finalize(toolCallAcc);

    // Phase 1: jika tool gambar dipaksa tetapi model tidak memanggilnya,
    // hentikan turn dengan status gagal yang jelas. Teks pembuka sudah
    // dibuang di atas agar klaim palsu tidak tersimpan.
    if (forceMediaTool) {
      const called = calls.some((c) => c.name === input.requiredMediaTool);
      if (!called) {
        errorCode = "MEDIA_TOOL_NOT_EXECUTED";
        error = "Permintaan gambar tidak bisa diselesaikan. Silakan coba lagi.";
        emitter.emitAtomic({
          type: "text",
          markdown: "_Permintaan gambar belum berhasil. Silakan coba lagi._",
        });
        break;
      }
    }

    if (accumulatedToolCalls.length + calls.length > env.TURN_MAX_TOOL_CALLS) {
      truncated = true;
      emitter.emitAtomic({
        type: "text",
        markdown:
          "Batas tindakan giliran ini tercapai. Langkah terakhir belum dijalankan.",
      });
      break;
    }

    if (iterFinishReason === "length") {
      const invalidArgsCount = calls.reduce((n, c) => {
        try {
          JSON.parse(c.args || "{}");
          return n;
        } catch {
          return n + 1;
        }
      }, 0);

      logger.warn(
        {
          iter,
          finishReason: iterFinishReason,
          completionTokens: usage?.completion_tokens,
          promptTokens: usage?.prompt_tokens,
          totalToolCalls: calls.length,
          invalidArgsCalls: invalidArgsCount,
          textLen: iterContent.length,
          sessionId: input.sessionId.toString(),
          model: input.model,
          maxTokens: input.maxTokens,
        },
        "output truncated by max_tokens (finish_reason=length)",
      );

      const hasPartialAnswer = emitter.blocks.some((block) => {
        if (block.type === "text") return block.markdown.trim().length > 0;
        if (block.type === "code") return block.content.trim().length > 0;
        return true;
      });

      let notice = "Jawaban terpotong karena mencapai batas token output.";

      if (calls.length > 0) {
        notice =
          "Batas token tercapai saat menyusun permintaan tool. Operasi terakhir belum dijalankan.";
      } else if (!hasPartialAnswer) {
        notice =
          "Batas token tercapai sebelum jawaban bisa ditampilkan. Coba pecah permintaan menjadi bagian yang lebih kecil.";
      }

      truncated = true;

      if (calls.length > 0 || !hasPartialAnswer) {
        error = notice;
        errorCode = "OUTPUT_TRUNCATED";
      }

      emitter.emitAtomic({
        type: "text",
        markdown: `_⚠️ ${notice}_`,
      });

      break;
    }

    if (terminalFirstStep) {
      const call = calls[0];
      let matchesRequest = calls.length === 1 && call?.name === "run_command";

      if (matchesRequest && call && input.terminalIntent !== "run_command") {
        try {
          const args: unknown = JSON.parse(call.args);

          matchesRequest =
            typeof args === "object" &&
            args !== null &&
            "command" in args &&
            args.command === input.terminalIntent;
        } catch {
          matchesRequest = false;
        }
      }

      if (!matchesRequest) {
        errorCode = "COMMAND_NOT_EXECUTED";
        error = "The requested command was not executed.";
        break;
      }
    }

    if (calls.length === 0) {
      if (input.fileAction) {
        errorCode = "FILE_ACTION_INCOMPLETE";
        error =
          input.fileAction === "create_file"
            ? "File belum berhasil dibuat. Silakan coba lagi."
            : "File belum berhasil ditampilkan. Coba sebutkan nama filenya.";
      } else {
        if (forcedSynthesis && hadSuccessfulTool) {
          const hasAnswer = emitter.blocks.some(
            (b) =>
              (b.type === "text" && b.markdown.trim().length > 0) ||
              (b.type === "code" && b.content.trim().length > 0),
          );
          if (!hasAnswer) {
            emitter.emitAtomic({
              type: "text",
              markdown:
                "_Belum ada jawaban final yang bisa dirumuskan dalam batas ini. Beberapa langkah sudah dijalankan untuk mengumpulkan informasi; coba pecah pertanyaan menjadi bagian yang lebih kecil._",
            });
          }
        }
        natural = true;
      }

      break;
    }

    if (
      input.fileAction &&
      calls.some((call) => call.name !== input.fileAction)
    ) {
      errorCode = "FILE_ACTION_INCOMPLETE";
      error = "Permintaan file belum berhasil diproses. Silakan coba lagi.";
      break;
    }

    workingMessages.push({
      role: "assistant",
      content: iterContent,
      tool_calls: calls.map((c) => ({
        id: c.id,
        type: "function" as const,
        function: { name: c.name, arguments: c.args },
      })),
    });

    let shouldBreak = false;
    let fileActionFailed = false;
    let editMessage: string | undefined;
    const deferredNotes: string[] = [];

    for (const call of calls) {
      if (input.signal.aborted) {
        aborted = true;
        break;
      }

      accumulatedToolCalls.push({
        id: call.id,
        name: call.name,
        argsJson: call.args,
      });

      input.callbacks.onToolStart(call.id, call.name);

      const name = hasFilePlan ? plannedName(call.args) : undefined;
      const beforeBlocks = emitter.blocks.length;
      const tool = getTool(call.name);
      let toolResult: ToolResult;

      try {
        if (
          hasFilePlan &&
          (call.name !== "create_file" || !name || !pendingFiles.has(name))
        ) {
          toolResult = errorResult(
            "UNEXPECTED_FILE",
            "Nama file tidak termasuk langkah yang belum selesai.",
          );
        } else {
          // Phase 4: server-side permission gate before any side effect.
          // Preserves the previous check order (media allowlist →
          // currentTools allowlist → tool existence) so error codes and
          // messages stay identical for existing callers. Tested via
          // checkToolCallPermission.
          const permission = checkToolCallPermission({
            callName: call.name,
            toolExists: Boolean(tool),
            ...(tool?.kind !== undefined ? { toolKind: tool.kind } : {}),
            inCurrentAllowlist: currentTools.some(
              (def) => def.function.name === call.name,
            ),
            inMediaAllowlist: Boolean(
              tool && input.allowedTools.has(tool.name),
            ),
          });
          if (!permission.allowed) {
            toolResult =
              permission.errorCode === "TOOL_NOT_FOUND"
                ? errorResult(permission.errorCode, permission.message, {
                    available: listToolNames(),
                  })
                : errorResult(permission.errorCode, permission.message);
          } else if (!tool) {
            // Defensive: checkToolCallPermission rejects this branch.
            toolResult = errorResult(
              "TOOL_NOT_FOUND",
              `Tool ${call.name} does not exist`,
              { available: listToolNames() },
            );
          } else {
            let duplicateResult: ToolResult | undefined;
            if (tool.name === "inspect_image") {
              try {
                const parsedArgs = JSON.parse(call.args || "{}") as {
                  fileId?: unknown;
                };
                const fileId =
                  typeof parsedArgs.fileId === "string"
                    ? parsedArgs.fileId
                    : null;
                if (fileId) {
                  if (inspectedFileIds.has(fileId)) {
                    duplicateResult = errorResult(
                      "ALREADY_INSPECTED",
                      "Gambar ini sudah dibaca ulang pada turn ini. Gunakan hasil sebelumnya untuk menjawab, atau akhiri dengan kendala spesifik lalu minta user crop area soal atau tulis opsi yang hilang.",
                    );
                  } else {
                    inspectedFileIds.add(fileId);
                  }
                }
              } catch {
                // biarkan executeWithRepair melaporkan INVALID_JSON
              }
            }
            if (duplicateResult !== undefined) {
              toolResult = duplicateResult;
            } else {
              toolResult = await executeWithRepair(
                tool,
                call.args,
                {
                  userId: input.userId,
                  sessionId: input.sessionId,
                  messageId: input.messageId,
                  abortSignal: input.signal,
                  emit: input.sseSend,
                  emitBlock: (b) => emitter.emitAtomic(b),
                  iteration: iter,
                  generation: input.generation,
                  askClarification: input.askClarification,
                },
                input.fileAction,
                input.resolveMediaAspect,
                input.fileActionOverride,
              );
            }
          }
        }
      } catch (err) {
        if (err instanceof ClarificationTimeoutError) {
          emitter.emitAtomic({
            type: "text",
            markdown:
              "_Pertanyaan klarifikasi tidak dijawab dan dibatalkan. Kirim pesan lagi kapan saja._",
          });
          input.callbacks.onToolEnd(call.id, false, "clarification timeout");
          natural = true;
          shouldBreak = true;
          break;
        }
        if (err instanceof ClarificationAbortedError) {
          input.callbacks.onToolEnd(call.id, false, "aborted");
          aborted = true;
          break;
        }
        throw err;
      }

      if (input.signal.aborted) {
        input.callbacks.onToolEnd(call.id, false, "aborted");
        aborted = true;
        break;
      }

      if (toolResult.ok) hadSuccessfulTool = true;

      if (
        tool?.name === "inspect_image" &&
        !toolResult.ok &&
        toolResult.errorCode !== "ALREADY_INSPECTED"
      ) {
        deferredNotes.push(INSPECT_FAILED_NOTE);
      }

      if (terminalFirstStep && call.name === "run_command" && !toolResult.ok) {
        const code = commandFailureCode(toolResult.errorCode);
        // Phase 6F — surface a human-readable message alongside the
        // machine code. The tool result content carries the per-command
        // detail; use it when available so users don't see a bare
        // "COMMAND_TIMEOUT" as the only feedback.
        const message = (() => {
          try {
            const parsed = JSON.parse(toolResult.content) as {
              message?: unknown;
            };
            if (
              typeof parsed.message === "string" &&
              parsed.message.trim()
            ) {
              return parsed.message;
            }
          } catch {
            // fall through
          }
          switch (code) {
            case "COMMAND_TIMEOUT":
              return "Perintah melewati batas waktu.";
            case "COMMAND_ABORTED":
              return "Perintah dibatalkan.";
            case "COMMAND_INVALID_INPUT":
              return "Argumen perintah tidak valid.";
            case "COMMAND_NOT_ALLOWED":
              return "Perintah tidak terdaftar pada terminal.";
            case "COMMAND_RATE_LIMIT":
              return "Batas pemakaian perintah tercapai. Coba lagi nanti.";
            default:
              return "Perintah gagal dijalankan.";
          }
        })();

        input.callbacks.onToolEnd(call.id, false, message);
        errorCode = code;
        error = message;
        break agentIterations;
      }

      if (
        hasFilePlan &&
        name &&
        toolResult.ok &&
        emitter.blocks
          .slice(beforeBlocks)
          .some((b) => b.type === "file" && b.name === name)
      ) {
        pendingFiles.delete(name);
      }
      if (input.fileAction && !toolResult.ok) {
        fileActionFailed = true;
        if (
          call.name === "place_image_in_pdf" &&
          toolResult.errorCode === "PDF_EDIT_FAILED"
        ) {
          const detail = JSON.parse(toolResult.content) as { message?: string };
          editMessage = detail.message;
        }

        logger.warn(
          {
            runId: String(input.messageId),
            action: input.fileAction,
            tool: call.name,
            errorCode: toolResult.errorCode ?? "UNKNOWN_TOOL_ERROR",
          },
          "file action failed",
        );
      }

      input.callbacks.onToolEnd(
        call.id,
        toolResult.ok,
        toolResult.ok ? `${call.name} ok` : "Operasi belum berhasil.",
        toolResult.ok ? undefined : toolResult.errorCode,
      );

      // Phase 4: bounded inspection before the tool result is handed
      // back to the agent. Limits per-result context growth, tracks
      // suspicious markers in a bounded prefix, and records the reason
      // (with origin + sizes) without logging the content itself. The
      // tool_call_id still ties the content to the assistant tool call,
      // so the model retains which tool produced it.
      const inspected = inspectToolResultForAgent({
        name: call.name,
        ok: toolResult.ok,
        content: toolResult.content,
        ...(toolResult.errorCode !== undefined
          ? { errorCode: toolResult.errorCode }
          : {}),
      });
      if (inspected.truncated || inspected.flags.length > 0) {
        logger.info(
          {
            metric: "tool.result.inspect.v1",
            runId: String(input.messageId),
            tool: call.name,
            ok: toolResult.ok,
            reason: inspected.reason,
            originalChars: toolResult.content.length,
            keptChars: inspected.content.length,
          },
          "tool result inspected",
        );
      }
      workingMessages.push({
        role: "tool",
        content: inspected.content,
        tool_call_id: call.id,
      });

      // Kalau tool media gagal (misal API key mati/limit), buang semua tool
      // di iterasi berikutnya supaya model terpaksa minta maaf/jawab teks,
      // bukan nge-loop manggil tool yang sama 8x.
      if (!toolResult.ok && tool?.kind === "media") {
        currentTools = [];
        // Inject system message tegas agar model tidak nge-print XML mentah
        workingMessages.push({
          role: "system",
          content:
            "Pembuatan media gagal. Sampaikan dampaknya secara singkat. Jangan mengklaim bahwa media sudah selesai.",
        });
      }
      // Phase 1: pastikan generate_image hanya dieksekusi sekali per turn.
      // Setelah sukses, tool media itu dilepas dari iterasi berikutnya.
      if (toolResult.ok && tool?.kind === "media") {
        currentTools = currentTools.filter(
          (t) => t.function.name !== call.name,
        );
      }

      if (toolResult.endTurn) {
        endTurnByChoices = true;
        shouldBreak = true;
      }
    }

    if (aborted) break;

    for (const note of new Set(deferredNotes)) {
      workingMessages.push({ role: "system", content: note });
    }

    if (input.fileAction) {
      const fileBlockCount = emitter.blocks.filter(
        (block) => block.type === "file",
      ).length;

      const presented = fileBlockCount > fileBlockCountAtStart;

      if (hasFilePlan && !fileActionFailed && pendingFiles.size > 0) continue;
      if (presented && !fileActionFailed) {
        natural = true;
      } else {
        errorCode = "FILE_ACTION_INCOMPLETE";
        error =
          editMessage ??
          (presented
            ? "Sebagian file sudah tersedia. Ada file lain yang belum berhasil diproses."
            : input.fileAction === "create_file"
              ? "File belum berhasil dibuat. Silakan coba lagi."
              : "File belum tersedia untuk ditampilkan. Coba sebutkan nama file yang dimaksud.");
      }

      break;
    }

    if (shouldBreak) {
      natural = true;
      break;
    }
  }

  if (!natural && !aborted && !error && !truncated) {
    truncated = true;
    emitter.emitAtomic({
      type: "text",
      markdown: "_Aku mencapai batas langkah, ini hasil sejauh ini._",
    });
  }

  return {
    blocks: emitter.blocks,
    toolCalls: accumulatedToolCalls,
    ...(usage !== undefined ? { usage } : {}),
    aborted,
    truncated,
    ...(error !== undefined ? { error } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    endTurnByChoices,
  };
}
