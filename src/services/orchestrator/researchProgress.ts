import { SUMMARY_MODEL } from "../../config/env.js";
import { chat, type ChatMessage } from "../llm/nvidiaClient.js";
import type {
  ResearchLocale,
  ResearchProgressEvent,
  ResearchRunState,
  ResearchStepProgress,
  ResearchStepState,
} from "../chat/sse.js"
import type { SseSend } from "./types.js";

export type TitleGenerator = (
  sessionId: string,
  messages: ChatMessage[],
) => Promise<string | null | undefined>;

export interface ResearchPlanStep {
  stepId: string;
  label: string;
  parentStepId?: string;
}

export interface ResearchPlan {
  taskTitle: string;
  locale: ResearchLocale;
  steps: ResearchPlanStep[];
}

const MAX_TITLE_LENGTH = 80;
const MAX_LABEL_LENGTH = 120;
const MIN_EMIT_INTERVAL_MS = 250;

function compactTopic(value: string): string {
  const marker = "\nPesan pengguna:\n";
  const markerIndex = value.indexOf(marker);
  const body =
    markerIndex >= 0 ? value.slice(markerIndex + marker.length) : value;

  const cleaned = body
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[`*_>#-]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .trim();

  return cleaned.slice(0, 72);
}

function sanitizeTitle(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = value
    .replace(/^["'“”]+|["'“”]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length < 3) return null;
  return cleaned.slice(0, MAX_TITLE_LENGTH);
}

function sanitizeLabel(value: string | null | undefined): string {
  if (!value) return "";
  return value.replace(/\s+/g, " ").trim().slice(0, MAX_LABEL_LENGTH);
}

function makeLabel(value: string, fallback: string): string {
  const text = sanitizeLabel(value) || fallback;
  return text.slice(0, MAX_LABEL_LENGTH);
}

function sanitizeStepId(value: string): string {
  const cleaned = value
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/_+/g, "_")
    .slice(0, 80);
  return cleaned || "source";
}

export function detectResearchLocale(text: string): ResearchLocale {
  const idHints =
    /\b(?:apa|bagaimana|jelaskan|bandingkan|ringkas|terbaru|kabar|berita|laporan|ketenagakerjaan|dampak|kebijakan|riset|sumber|menurut|data|tren|analisis|tolong|cari|carikan)\b/i;
  const enHints =
    /\b(?:what|how|explain|compare|summarize|latest|news|report|impact|policy|research|source|according|data|trend|analysis|please|find)\b/i;

  const hasId = idHints.test(text);
  const hasEn = enHints.test(text);

  if (hasId && !hasEn) return "id";
  if (hasEn && !hasId) return "en";
  return "id";
}

function heuristicTaskTitle(text: string, locale: ResearchLocale): string {
  const topic = compactTopic(text);
  if (locale === "en") {
    return topic ? `Research: ${topic}` : "Web research";
  }
  return topic ? `Riset: ${topic}` : "Riset web";
}

function baseSteps(
  taskTitle: string,
  locale: ResearchLocale,
): ResearchPlanStep[] {
  const topic =
    taskTitle.replace(/^(?:riset|research)\s*:?\s*/i, "").trim() || taskTitle;

  if (locale === "en") {
    return [
      { stepId: "plan", label: "Planning the research" },
      {
        stepId: "search",
        label: makeLabel(
          `Searching sources about ${topic}`,
          "Searching sources",
        ),
      },
      { stepId: "read", label: "Reading sources" },
      { stepId: "synthesize", label: "Composing the answer" },
    ];
  }

  return [
    { stepId: "plan", label: "Menyusun rencana riset" },
    {
      stepId: "search",
      label: makeLabel(`Mencari sumber tentang ${topic}`, "Mencari sumber"),
    },
    { stepId: "read", label: "Membaca sumber" },
    { stepId: "synthesize", label: "Menyusun jawaban" },
  ];
}

export async function createResearchPlan(opts: {
  sessionId: string;
  text: string;
  generateTitle?: TitleGenerator;
  signal?: AbortSignal;
}): Promise<ResearchPlan> {
  const locale = detectResearchLocale(opts.text);
  const fallbackTitle = heuristicTaskTitle(opts.text, locale);

  let taskTitle = fallbackTitle;

  if (opts.signal) {
    try {
      const response = await chat({
        model: SUMMARY_MODEL,
        temperature: 0.2,
        max_tokens: 512,
        messages: [
          { role: "system", content: `Return JSON only with short public labels in ${locale}. Keys: title, plan, search, read, synthesize. Describe the intended actions for this topic. No internal reasoning.` },
          { role: "user", content: opts.text.slice(0, 1200) },
        ],
      }, opts.signal, 4000);
      const data = JSON.parse(response.choices[0]?.message?.content ?? "{}");
      if (typeof data.title === "string") taskTitle = sanitizeTitle(data.title) ?? fallbackTitle;
      const steps = baseSteps(taskTitle, locale).map((step) => ({
        ...step,
        label: typeof data[step.stepId] === "string" ? makeLabel(data[step.stepId], step.label) : step.label,
      }));
      return { taskTitle, locale, steps };
    } catch {
      // The caller handles cancellation and the shared deadline after planning.
    }
  }
  if (opts.generateTitle) {
    try {
      const generated = await opts.generateTitle(`${opts.sessionId}:research`, [
        {
          role: "system",
          content:
            locale === "en"
              ? "You name a public research task. Reply with only a short title, at most 8 words, no quotes, no explanation."
              : "Kamu memberi judul publik singkat untuk tugas riset. Balas hanya judul, maksimal 8 kata, tanpa tanda kutip, tanpa penjelasan.",
        },
        {
          role: "user",
          content: opts.text.slice(0, 4_000),
        },
      ]);

      taskTitle = sanitizeTitle(generated) ?? fallbackTitle;
    } catch {
      taskTitle = fallbackTitle;
    }
  }

  return {
    taskTitle,
    locale,
    steps: baseSteps(taskTitle, locale),
  };
}

export function buildSourceReadSteps(
  sources: ReadonlyArray<{
    id: string;
    label?: string;
    title?: string;
    url?: string;
  }>,
  parentStepId: string,
  locale: ResearchLocale,
): ResearchPlanStep[] {
  const seen = new Set<string>();

  return sources.map((source, index) => {
    const base = sanitizeStepId(source.id || `source-${index + 1}`);
    let stepId = `read:${base}`;
    let suffix = 2;

    while (seen.has(stepId)) {
      stepId = `read:${base}-${suffix}`;
      suffix += 1;
    }
    seen.add(stepId);

    const title = sanitizeLabel(source.title || source.label);
    const label = title
      ? locale === "en"
        ? `Reading ${title}`
        : `Membaca ${title}`
      : locale === "en"
        ? "Reading source"
        : "Membaca sumber";

    return {
      stepId,
      parentStepId,
      label: makeLabel(
        label,
        locale === "en" ? "Reading source" : "Membaca sumber",
      ),
    };
  });
}

function fallbackStepLabel(
  state: ResearchStepState,
  locale: ResearchLocale,
): string {
  if (locale === "en") {
    switch (state) {
      case "pending":
        return "Waiting";
      case "running":
        return "In progress";
      case "done":
        return "Done";
      case "failed":
        return "Failed";
      case "skipped":
        return "Skipped";
    }
  }

  switch (state) {
    case "pending":
      return "Menunggu";
    case "running":
      return "Sedang berjalan";
    case "done":
      return "Selesai";
    case "failed":
      return "Gagal";
    case "skipped":
      return "Dilewati";
  }
}

function fallbackRunLabel(
  state: ResearchRunState,
  locale: ResearchLocale,
): string {
  if (locale === "en") {
    switch (state) {
      case "running":
        return "In progress";
      case "done":
        return "Research finished";
      case "failed":
        return "Research failed";
      case "cancelled":
        return "Research stopped";
      case "skipped":
        return "Research skipped";
    }
  }

  switch (state) {
    case "running":
      return "Sedang berjalan";
    case "done":
      return "Riset selesai";
    case "failed":
      return "Riset gagal";
    case "cancelled":
      return "Riset dihentikan";
    case "skipped":
      return "Riset dilewati";
  }
}

export function publicResearchLabel(
  label: string,
  state: ResearchStepState,
  locale: ResearchLocale,
): string {
  const text = sanitizeLabel(label);
  return text || fallbackStepLabel(state, locale);
}

export class ResearchProgressEmitter {
  private readonly steps = new Map<string, ResearchStepProgress>();
  private readonly order: string[] = [];
  private revision = 1;
  private sequence = 0;
  private lastSentAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private runState: ResearchRunState = "running";
  private currentLabelOverride = "";

  constructor(
    private readonly opts: {
      send: SseSend;
      runId: string;
      sessionId: string;
      taskTitle: string;
      locale: ResearchLocale;
    },
  ) {}

  start(steps: ResearchPlanStep[]): void {
    this.addSteps(steps, this.revision);
    this.emit(true);
  }

  addSteps(steps: ResearchPlanStep[], revision = this.revision): void {
    if (this.closed) return;
    this.revision = Math.max(this.revision, revision);

    for (const step of steps) {
      const existing = this.steps.get(step.stepId);
      if (existing) {
        if (step.label.trim()) {
          existing.label = publicResearchLabel(
            step.label,
            existing.state,
            this.opts.locale,
          );
        }
        if (step.parentStepId && !existing.parentStepId) {
          existing.parentStepId = step.parentStepId;
        }
        continue;
      }

      this.order.push(step.stepId);
      this.steps.set(step.stepId, {
        stepId: step.stepId,
        revision: this.revision,
        index: this.order.length - 1,
        label: publicResearchLabel(step.label, "pending", this.opts.locale),
        state: "pending",
        ...(step.parentStepId ? { parentStepId: step.parentStepId } : {}),
      });
    }
  }

  setStep(stepId: string, state: ResearchStepState, label?: string): void {
    if (this.closed) return;
    const step = this.steps.get(stepId);
    if (!step) return;

    const changedState = step.state !== state;
    step.state = state;

    if (label && label.trim()) {
      const next = publicResearchLabel(label, state, this.opts.locale);
      if (next !== step.label) step.label = next;
    }

    if (changedState || state === "failed") {
      this.currentLabelOverride = "";
      this.emit(true);
    } else {
      this.schedule(false);
    }
  }

  setCurrentLabel(label: string): void {
    if (this.closed) return;
    const next = publicResearchLabel(label, "running", this.opts.locale);
    if (next === this.currentLabelOverride) return;
    this.currentLabelOverride = next;
    this.schedule(false);
  }

  finish(state: ResearchRunState): void {
    if (this.closed) return;
    this.runState = state;

    for (const step of this.steps.values()) {
      if (
        state === "done" &&
        (step.state === "running" || step.state === "pending")
      ) {
        step.state = "done";
      } else if (state === "cancelled" || state === "skipped") {
        if (step.state === "running" || step.state === "pending") {
          step.state = "skipped";
        }
      } else if (state === "failed" && step.state === "running") {
        step.state = "failed";
      } else if (state === "failed" && step.state === "pending") {
        step.state = "skipped";
      }
    }

    this.currentLabelOverride = "";
    this.emit(true);
    this.dispose();
  }

  cancel(): void {
    this.finish("cancelled");
  }

  private schedule(force: boolean): void {
    if (this.closed) return;

    const now = Date.now();
    const elapsed = now - this.lastSentAt;

    if (force || elapsed >= MIN_EMIT_INTERVAL_MS) {
      this.emitNow();
      return;
    }

    if (this.timer) return;

    this.timer = setTimeout(() => {
      this.timer = null;
      this.emitNow();
    }, MIN_EMIT_INTERVAL_MS - elapsed);
  }

  private emit(force: boolean): void {
    this.schedule(force);
  }

  private emitNow(): void {
    if (this.closed) return;

    this.lastSentAt = Date.now();
    this.sequence += 1;

    const payload: ResearchProgressEvent = {
      type: "research.progress",
      runId: this.opts.runId,
      sessionId: this.opts.sessionId,
      taskTitle: sanitizeTitle(this.opts.taskTitle) ?? this.opts.taskTitle,
      locale: this.opts.locale,
      revision: this.revision,
      sequence: this.sequence,
      state: this.runState,
      currentLabel: this.resolveCurrentLabel(),
      steps: this.snapshot(),
      timestamp: new Date().toISOString(),
    };

    this.opts.send("research.progress", payload);
  }

  private resolveCurrentLabel(): string {
    if (this.currentLabelOverride) return this.currentLabelOverride;

    const running = [...this.steps.values()].find(
      (step) => step.state === "running",
    );
    if (running) {
      return publicResearchLabel(running.label, "running", this.opts.locale);
    }

    return fallbackRunLabel(this.runState, this.opts.locale);
  }

  private snapshot(): ResearchStepProgress[] {
    return this.order.flatMap((id) => {
      const step = this.steps.get(id);
      return step ? [{ ...step }] : [];
    });
  }

  private dispose(): void {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
