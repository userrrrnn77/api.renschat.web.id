// src/services/metrics/registry.ts

export type LabelValues = Record<
  string,
  string | number | boolean | null | undefined
>;

export const OVERFLOW_LABEL = "other";

const DEFAULT_MAX_SERIES = 200;
const NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const UNSAFE_VALUE = /[^A-Za-z0-9_.:/-]/g;

export const FORBIDDEN_LABEL_NAMES: ReadonlySet<string> = new Set([
  "userId",
  "user_id",
  "user",
  "runId",
  "run_id",
  "run",
  "sessionId",
  "session_id",
  "session",
  "messageId",
  "message_id",
  "fileId",
  "file_id",
  "file",
  "filename",
  "prompt",
  "text",
  "email",
  "traceId",
  "trace_id",
  "requestId",
  "request_id",
  "callId",
  "call_id",
  "le",
]);

export interface MetricOptions {
  name: string;
  help: string;
  labelNames?: readonly string[];
  allowed?: Readonly<Record<string, ReadonlySet<string>>>;
  maxSeries?: number;
}

export function cleanLabelValue(value: unknown): string {
  if (value === undefined || value === null) return "none";
  const cleaned = String(value).slice(0, 64).replace(UNSAFE_VALUE, "_");
  return cleaned === "" ? "none" : cleaned;
}

function labelText(
  names: readonly string[],
  values: readonly string[],
  extra?: readonly [string, string],
): string {
  const parts = names.map((n, i) => `${n}="${values[i]}"`);
  if (extra) parts.push(`${extra[0]}="${extra[1]}"`);
  return parts.length > 0 ? `{${parts.join(",")}}` : "";
}

interface Renderable {
  readonly name: string;
  render(): string[];
  reset(): void;
}

abstract class Series<S> implements Renderable {
  readonly name: string;
  readonly help: string;
  readonly labelNames: readonly string[];
  private readonly allowed: Readonly<Record<string, ReadonlySet<string>>>;
  private readonly maxSeries: number;
  private readonly entries = new Map<string, { values: string[]; state: S }>();
  protected abstract readonly kind: "counter" | "gauge" | "histogram";

  constructor(opts: MetricOptions) {
    if (!NAME_RE.test(opts.name)) {
      throw new Error(`Invalid metric name: ${opts.name}`);
    }
    const names = opts.labelNames ?? [];
    for (const label of names) {
      if (!LABEL_RE.test(label) || FORBIDDEN_LABEL_NAMES.has(label)) {
        throw new Error(`Forbidden or invalid label name: ${label}`);
      }
    }
    this.name = opts.name;
    this.help = opts.help.replace(/\s+/g, " ");
    this.labelNames = names;
    this.allowed = opts.allowed ?? {};
    this.maxSeries = Math.max(1, opts.maxSeries ?? DEFAULT_MAX_SERIES);
  }

  protected abstract create(): S;
  protected abstract lines(values: string[], state: S): string[];

  protected state(labels: LabelValues = {}): S {
    let values = this.labelNames.map((name) => {
      const raw = cleanLabelValue(labels[name]);
      const allow = this.allowed[name];
      return allow && !allow.has(raw) ? OVERFLOW_LABEL : raw;
    });
    let key = values.join("\u0001");
    let entry = this.entries.get(key);
    if (!entry && this.entries.size >= this.maxSeries) {
      values = this.labelNames.map(() => OVERFLOW_LABEL);
      key = values.join("\u0001");
      entry = this.entries.get(key);
    }
    if (!entry) {
      entry = { values, state: this.create() };
      this.entries.set(key, entry);
    }
    return entry.state;
  }

  seriesCount(): number {
    return this.entries.size;
  }

  render(): string[] {
    const out = [
      `# HELP ${this.name} ${this.help}`,
      `# TYPE ${this.name} ${this.kind}`,
    ];
    for (const entry of this.entries.values()) {
      out.push(...this.lines(entry.values, entry.state));
    }
    return out;
  }

  reset(): void {
    this.entries.clear();
  }
}

export class Counter extends Series<{ value: number }> {
  protected readonly kind = "counter" as const;

  protected create(): { value: number } {
    return { value: 0 };
  }

  inc(labels: LabelValues = {}, by = 1): void {
    if (!Number.isFinite(by) || by < 0) return;
    this.state(labels).value += by;
  }

  protected lines(values: string[], state: { value: number }): string[] {
    return [`${this.name}${labelText(this.labelNames, values)} ${state.value}`];
  }
}

export class Gauge extends Series<{ value: number }> {
  protected readonly kind = "gauge" as const;

  protected create(): { value: number } {
    return { value: 0 };
  }

  set(labels: LabelValues, value: number): void {
    if (!Number.isFinite(value)) return;
    this.state(labels).value = value;
  }

  inc(labels: LabelValues = {}, by = 1): void {
    if (!Number.isFinite(by)) return;
    this.state(labels).value += by;
  }

  dec(labels: LabelValues = {}, by = 1): void {
    if (!Number.isFinite(by)) return;
    this.state(labels).value -= by;
  }

  get(labels: LabelValues = {}): number {
    return this.state(labels).value;
  }

  protected lines(values: string[], state: { value: number }): string[] {
    return [`${this.name}${labelText(this.labelNames, values)} ${state.value}`];
  }
}

interface HistogramState {
  buckets: number[];
  sum: number;
  count: number;
}

const DEFAULT_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120];

export class Histogram extends Series<HistogramState> {
  protected readonly kind = "histogram" as const;
  private readonly bounds: readonly number[];

  constructor(opts: MetricOptions & { buckets?: readonly number[] }) {
    super(opts);
    const bounds = [...(opts.buckets ?? DEFAULT_BUCKETS)].sort((a, b) => a - b);
    if (bounds.length === 0 || bounds.some((b) => !Number.isFinite(b))) {
      throw new Error(`Invalid buckets for ${opts.name}`);
    }
    this.bounds = bounds;
  }

  protected create(): HistogramState {
    return { buckets: this.bounds.map(() => 0), sum: 0, count: 0 };
  }

  observe(labels: LabelValues, value: number): void {
    if (!Number.isFinite(value) || value < 0) return;
    const state = this.state(labels);
    for (let i = 0; i < this.bounds.length; i++) {
      if (value <= this.bounds[i]) state.buckets[i] += 1;
    }
    state.sum += value;
    state.count += 1;
  }

  protected lines(values: string[], state: HistogramState): string[] {
    const out = this.bounds.map(
      (bound, i) =>
        `${this.name}_bucket${labelText(this.labelNames, values, ["le", String(bound)])} ${state.buckets[i]}`,
    );
    out.push(
      `${this.name}_bucket${labelText(this.labelNames, values, ["le", "+Inf"])} ${state.count}`,
      `${this.name}_sum${labelText(this.labelNames, values)} ${state.sum}`,
      `${this.name}_count${labelText(this.labelNames, values)} ${state.count}`,
    );
    return out;
  }
}

export class Registry {
  private readonly metrics = new Map<string, Renderable>();
  private readonly collectors: Array<() => void> = [];

  private add<T extends Renderable>(metric: T): T {
    if (this.metrics.has(metric.name)) {
      throw new Error(`Metric already registered: ${metric.name}`);
    }
    this.metrics.set(metric.name, metric);
    return metric;
  }

  counter(opts: MetricOptions): Counter {
    return this.add(new Counter(opts));
  }

  gauge(opts: MetricOptions): Gauge {
    return this.add(new Gauge(opts));
  }

  histogram(opts: MetricOptions & { buckets?: readonly number[] }): Histogram {
    return this.add(new Histogram(opts));
  }

  addCollector(fn: () => void): void {
    this.collectors.push(fn);
  }

  render(): string {
    for (const collect of this.collectors) {
      try {
        collect();
      } catch {
        // collector failure must not break scraping
      }
    }
    const lines: string[] = [];
    for (const metric of this.metrics.values()) lines.push(...metric.render());
    return `${lines.join("\n")}\n`;
  }

  reset(): void {
    for (const metric of this.metrics.values()) metric.reset();
  }
}

export const registry = new Registry();
