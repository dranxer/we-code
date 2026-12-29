import { structuredPatch } from "diff";
import type { Answer, UI, Usage } from "../agent.ts";
import { estimateCost } from "../cost.ts";
import type { Mode } from "../permissions.ts";
import { clean } from "../text.ts";

export interface DiffLine { mark: "+" | "-" | " " | "@"; text: string }
type Body =
  | { kind: "user" | "text" | "thinking" | "notice" | "info" | "result" | "error"; text: string }
  | { kind: "tool"; name: string; text: string }
  | { kind: "diff"; lines: DiffLine[] };
/** One finished piece of history. It is printed once and never changes. */
export type Item = Body & { id: number };

export interface Totals extends Usage {
  cost: number | undefined;
  helpers: Usage;
}
export interface Choice { label: string; value: string; hint?: string }
export interface State {
  items: Item[];
  /** The line being streamed right now. */
  live: { type: "text" | "thinking"; text: string } | undefined;
  ask: { action: string; resource: string; always: string | undefined; answer(a: Answer): void } | undefined;
  picker: { title: string; choices: Choice[]; pick(value: string | undefined): void } | undefined;
  busySince: number | undefined;
  mode: Mode;
  model: string;
  context: Usage | undefined;
  totals: Totals;
  files: string[];
}

export const EMPTY_TOTALS = (): Totals => ({ input: 0, cached: 0, output: 0, cost: undefined, helpers: { input: 0, cached: 0, output: 0 } });

export function diffLines(before: string, after: string): DiffLine[] {
  const patch = structuredPatch("", "", before, after, "", "", { context: 3 });
  return patch.hunks.flatMap((h) => [
    { mark: "@" as const, text: `line ${h.newStart}` },
    ...h.lines.filter((l) => l[0] !== "\\").map((l): DiffLine => (l[0] === "+" || l[0] === "-" ? { mark: l[0], text: clean(l.slice(1)) } : { mark: " ", text: clean(l.slice(1)) })),
  ]);
}

/** Holds what is on screen. The agent writes to it through `ui`; the Ink components read it. */
export class Store {
  state: State;
  private listeners = new Set<() => void>();
  private nextId = 0;
  readonly ui: UI;

  constructor(model: string, mode: Mode) {
    this.state = { items: [], live: undefined, ask: undefined, picker: undefined, busySince: undefined, mode, model, context: undefined, totals: EMPTY_TOTALS(), files: [] };
    this.ui = {
      delta: ({ type, text }) => {
        if (this.state.live && this.state.live.type !== type) this.flush();
        // Whole lines move to history at once, so the live part of the screen stays small.
        const lines = ((this.state.live?.text ?? "") + clean(text)).split("\n");
        const rest = lines.pop()!;
        if (lines.length) this.push({ kind: type, text: lines.join("\n") });
        this.set({ live: { type, text: rest } });
      },
      tool: (name, summary, diff) => {
        this.push({ kind: "tool", name: clean(name), text: clean(summary).slice(0, 300) });
        if (diff) this.push({ kind: "diff", lines: diffLines(diff.before, diff.after) });
      },
      toolResult: (name, text, isError, label) => {
        const lines = clean(label ? `${label}: ${text}` : text).split("\n");
        const max = name === "todo" ? 50 : name === "edit" || name === "write" ? 12 : 6;
        const more = lines.length > max ? [`… ${lines.length - max} more lines`] : [];
        this.push({ kind: isError ? "error" : "result", text: [...lines.slice(0, max).map((l) => l.slice(0, 300)), ...more].join("\n") });
      },
      notice: (text) => this.push({ kind: "notice", text: clean(text) }),
      usage: (u, agent) => {
        const prev = this.state.totals;
        const deltaCost = estimateCost(this.state.model, u);
        const totals: Totals = {
          input: prev.input + u.input,
          cached: prev.cached + u.cached,
          output: prev.output + u.output,
          cost: deltaCost !== undefined ? (prev.cost ?? 0) + deltaCost : prev.cost,
          helpers: agent
            ? { input: prev.helpers.input + u.input, cached: prev.helpers.cached + u.cached, output: prev.helpers.output + u.output }
            : prev.helpers,
        };
        this.set(agent ? { totals } : { context: u, totals });
      },
      approve: (req, preview, canAlways, signal) =>
        new Promise((resolve, reject) => {
          const finish = (done: () => void) => {
            signal.removeEventListener("abort", onAbort);
            this.set({ ask: undefined });
            done();
          };
          const onAbort = () => finish(() => reject(signal.reason));
          if (signal.aborted) return reject(signal.reason);
          signal.addEventListener("abort", onAbort);
          // The whole request goes to history, where it can be scrolled and read in full.
          if (req.action !== "edit") this.push({ kind: "info", text: clean(preview) });
          const always = req.action === "edit" ? "all project edits this session" : req.action === "webfetch" ? "this website this session" : req.action === "mcp" ? "this tool this session" : "this exact one this session";
          this.set({ ask: { action: req.action, resource: clean(req.resource), always: canAlways ? always : undefined, answer: (a) => finish(() => resolve(a)) } });
        }),
    };
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  snapshot = () => this.state;

  set(change: Partial<State>): void {
    this.state = { ...this.state, ...change };
    for (const l of this.listeners) l();
  }

  push(item: Body): void {
    if (item.kind !== "text" && item.kind !== "thinking") this.flush();
    this.set({ items: [...this.state.items, { ...item, id: this.nextId++ }] });
  }

  clear(): void {
    this.set({ items: [], live: undefined });
  }

  /** Moves the unfinished streamed line to history. */
  flush(): void {
    const { live } = this.state;
    if (!live) return;
    this.set({ live: undefined });
    if (live.text) this.push({ kind: live.type, text: live.text });
  }

  choose(title: string, choices: Choice[]): Promise<string | undefined> {
    return new Promise((resolve) => {
      this.set({
        picker: {
          title,
          choices,
          pick: (value) => {
            this.set({ picker: undefined });
            resolve(value);
          },
        },
      });
    });
  }
}
