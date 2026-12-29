import { createHash } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { AgentDef } from "./agents.ts";
import type { Config } from "./config.ts";
import type { LanguageServers } from "./lsp.ts";
import { splitModel } from "./models.ts";
import { isProtected, type Mode, type Permissions, type Request } from "./permissions.ts";
import { buildSystemPrompt, modeNote } from "./prompt.ts";
import { BrokenReplyError, type Delta, type Provider, type Reply, type ToolSpec } from "./provider.ts";
import { Session } from "./session.ts";
import { TOOLS } from "./tools/index.ts";
import type { Diff, Plan, Tool, ToolContext } from "./tools/tool.ts";

export type Answer = "once" | "always" | "no";
export interface Usage { input: number; cached: number; output: number }
export interface UI {
  delta(d: Delta): void;
  tool(name: string, summary: string, diff?: Diff): void;
  /** `label` says whose result this is when several tools run at once. */
  toolResult(name: string, text: string, isError: boolean, label?: string): void;
  notice(text: string): void;
  usage(u: Usage, agent?: string): void;
  approve(req: Request, preview: string, canAlways: boolean, signal: AbortSignal): Promise<Answer>;
}

type ToolUse = Extract<Reply["content"][number], { type: "tool_use" }>;
type ToolResult = Anthropic.Beta.Messages.BetaToolResultBlockParam;

const MAX_STEPS = 100;
const MAX_PARALLEL = 4;
const DOOM_LOOP_LIMIT = 3;

/** Deterministic key for detecting repeated identical tool calls. */
function callSignature(name: string, input: unknown): string {
  const canonical = (v: unknown): unknown =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]))
      : Array.isArray(v) ? v.map(canonical) : v;
  return `${name}:${JSON.stringify(canonical(input))}`;
}

/** Abort-aware delay for retry backoff. */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const toSpec = (t: Tool): ToolSpec => {
  const { $schema: _, ...schema } = t.jsonSchema ?? z.toJSONSchema(t.schema);
  return { name: t.name, description: t.description, input_schema: schema as ToolSpec["input_schema"], eager_input_streaming: true };
};
/** Changes whenever the tool list does. See Session.adoptTools. */
export const toolsVersion = (tools: Tool[]) => createHash("sha256").update(JSON.stringify(tools.map(toSpec))).digest("hex").slice(0, 16);

/** Some models send null for optional inputs they do not use. */
const withoutNulls = (input: unknown) =>
  input && typeof input === "object" && !Array.isArray(input) ? Object.fromEntries(Object.entries(input).filter(([, v]) => v !== null)) : input;

/** Lets one approval question finish before the next one starts. */
class Gate {
  private last: Promise<unknown> = Promise.resolve();
  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.last.then(task);
    this.last = result.catch(() => {});
    return result;
  }
}

export interface AgentOptions {
  session: Session;
  config: Pick<Config, "model" | "effort">;
  provider: Provider;
  permissions: Permissions;
  ctx: ToolContext;
  ui: UI;
  /** Built-in tools plus any from MCP servers. */
  tools?: Tool[];
  helpers?: Map<string, AgentDef>;
  lsp?: LanguageServers;
}

export class Agent {
  session: Session;
  readonly config: Pick<Config, "model" | "effort">;
  private o: AgentOptions;
  private ui: UI;
  private permissions: Permissions;
  private gate: Gate;
  private tools: Tool[];
  private specs: ToolSpec[];
  private isHelper: boolean;
  private announcedMode: Mode | undefined;
  private notes: string[] = [];
  private lastCallSig: string | undefined;
  private repeatCount = 0;

  constructor(o: AgentOptions, helper?: { tools: string[]; gate: Gate }) {
    this.o = o;
    this.session = o.session;
    this.config = o.config;
    this.ui = o.ui;
    this.permissions = o.permissions;
    this.isHelper = helper !== undefined;
    this.gate = helper?.gate ?? new Gate();
    this.tools = helper ? TOOLS.filter((t) => helper.tools.includes(t.name)) : (o.tools ?? TOOLS);
    this.specs = this.tools.map(toSpec);
    if (!helper) o.ctx.delegate = (name, prompt, signal) => this.delegate(name, prompt, signal);
  }

  reset(session: Session): void {
    this.session = session;
    this.announcedMode = undefined;
    this.notes = [];
    this.lastCallSig = undefined;
    this.repeatCount = 0;
    this.o.ctx.forget();
  }

  /** Something the model should learn with the next user message. */
  note(text: string): void {
    this.notes.push(text);
  }

  /** Runs one user turn. Returns true if the model finished it. `title` names a new session. */
  async send(prompt: string, signal: AbortSignal, title = prompt): Promise<boolean> {
    if (!this.isHelper) this.o.ctx.beginTurn();
    this.lastCallSig = undefined;
    this.repeatCount = 0;
    const { mode } = this.permissions;
    if (mode !== this.announcedMode) this.notes.push(modeNote(mode));
    this.announcedMode = mode;
    const text = [...this.notes, prompt].join("\n\n");
    this.notes = [];
    this.session.data.title ??= title.replace(/\s+/g, " ").slice(0, 80);
    await this.session.append({ role: "user", content: [{ type: "text", text }] });

    for (let step = 0; step < MAX_STEPS; step++) {
      const reply = await this.request(signal);
      const u = reply.usage;
      const cached = u.cache_read_input_tokens ?? 0;
      this.ui.usage({ input: u.input_tokens + cached + (u.cache_creation_input_tokens ?? 0), cached, output: u.output_tokens });
      if (reply.stop_reason === "refusal") {
        const category = reply.stop_details?.type === "refusal" ? reply.stop_details.category : undefined;
        this.ui.notice(`The model declined this request${category ? ` (${category})` : ""}. Rephrase it, or use /new to start over.`);
        return false;
      }
      if (reply.content.length) await this.session.append({ role: "assistant", content: reply.content as Anthropic.Beta.Messages.BetaContentBlockParam[] });

      const calls = reply.content.filter((b): b is ToolUse => b.type === "tool_use");
      if (calls.length) {
        const content =
          reply.stop_reason === "tool_use"
            ? await this.executeAll(calls, signal)
            : calls.map((c) => this.result(c, "Not run: the reply was cut off. Use smaller steps.", true));
        await this.session.append({ role: "user", content });
        signal.throwIfAborted();
        continue;
      }
      switch (reply.stop_reason) {
        case "end_turn":
        case "stop_sequence":
          return true;
        case "pause_turn":
        case "compaction":
          continue;
        case "model_context_window_exceeded":
          this.ui.notice("The conversation is too long for this model. Use /new to start over.");
          return false;
        default:
          this.ui.notice(`The reply stopped early (${reply.stop_reason}). Type "continue" to go on.`);
          return false;
      }
    }
    this.ui.notice(`Stopped after ${MAX_STEPS} steps. Type "continue" to go on.`);
    return false;
  }

  private async request(signal: AbortSignal): Promise<Reply> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.o.provider.stream(
          { ...this.config, system: this.session.data.system, messages: this.session.data.messages, tools: this.specs, signal },
          (d) => this.ui.delta(d),
        );
      } catch (e) {
        if (!(e instanceof BrokenReplyError) || attempt >= 2) throw e;
        this.ui.notice("The reply broke off. Trying again.");
        await delay(500 * (attempt + 1), signal);
      }
    }
  }

  /** Runs calls in order, except that neighbouring slow, independent ones run together. */
  private async executeAll(calls: ToolUse[], signal: AbortSignal): Promise<ToolResult[]> {
    const parallel = (c: ToolUse | undefined) => this.tools.some((t) => t.name === c?.name && t.parallel);
    const results: ToolResult[] = [];
    while (results.length < calls.length) {
      const start = results.length;
      let end = start + 1;
      while (parallel(calls[start]) && parallel(calls[end]) && end - start < MAX_PARALLEL) end++;
      results.push(...(await Promise.all(calls.slice(start, end).map((c) => this.execute(c, signal)))));
    }
    return results;
  }

  private result(call: ToolUse, content: string, isError: boolean, label?: string): ToolResult {
    this.ui.toolResult(call.name, content, isError, label);
    return { type: "tool_result", tool_use_id: call.id, content, is_error: isError };
  }

  private async execute(call: ToolUse, signal: AbortSignal): Promise<ToolResult> {
    let label: string | undefined;
    try {
      signal.throwIfAborted();
      const tool = this.tools.find((t) => t.name === call.name);
      if (!tool) throw new Error(`Unknown tool: ${call.name}`);
      const input = tool.schema.safeParse(tool.jsonSchema ? call.input : withoutNulls(call.input));
      if (!input.success) throw new Error(`Invalid input: ${z.prettifyError(input.error)}`);

      const sig = callSignature(call.name, input.data);
      if (sig === this.lastCallSig) {
        this.repeatCount++;
        if (this.repeatCount >= DOOM_LOOP_LIMIT) {
          throw new Error(`Stopped repeating the exact same "${call.name}" call (${this.repeatCount} times in a row). Try a different approach or ask the user for help.`);
        }
      } else {
        this.lastCallSig = sig;
        this.repeatCount = 1;
      }

      const plan = await tool.prepare(input.data, this.o.ctx);
      label = plan.label;
      this.ui.tool(tool.name, plan.preview.split("\n")[0]!, plan.diff);
      await this.authorize(plan, signal);
      const output = await plan.run(signal);
      return this.result(call, output + (await this.errorsAfterEdit(plan, signal)), false, label);
    } catch (e) {
      const message = signal.aborted ? "Interrupted by the user." : e instanceof Error ? e.message : String(e);
      return this.result(call, message, true, label);
    }
  }

  private async authorize(plan: Plan, signal: AbortSignal): Promise<void> {
    const check = () => {
      const checks = plan.requests.map((req) => ({ req, effect: this.permissions.check(req) }));
      const denied = checks.find((c) => c.effect === "deny");
      if (denied) throw new Error(`Blocked by the permission rules (${denied.req.action}, ${this.permissions.mode} mode).`);
      return checks.filter((c) => c.effect === "ask").map((c) => c.req);
    };
    if (check().length) {
      await this.gate.run(async () => {
        // An answer given while this call waited may already cover it.
        for (const req of check()) {
          signal.throwIfAborted();
          const canAlways = !isProtected(req);
          const answer = await this.ui.approve(req, plan.preview, canAlways, signal);
          if (answer === "no") throw new Error("The user declined this action.");
          if (answer === "always" && canAlways) this.permissions.grant(req);
        }
      });
    }
    signal.throwIfAborted();
  }

  /** Type errors in a file that was just changed. Problems here never fail the edit itself. */
  private async errorsAfterEdit(plan: Plan, signal: AbortSignal): Promise<string> {
    const { lsp, ctx } = this.o;
    const { edited } = plan;
    if (!lsp || !edited || edited.outside) return "";
    const server = lsp.serverFor(edited.abs);
    if (!server) return "";
    const req = { action: "lsp", resource: server };
    const allowed = await this.gate.run(async () => {
      if (lsp.serverFor(edited.abs) !== server) return false;
      const effect = this.permissions.check(req);
      if (effect !== "ask") return effect === "allow";
      const answer = await this.ui.approve(req, `Start the ${server} language server to check edited files for errors this session?\nIt may run code that belongs to this project.`, false, signal);
      if (answer !== "no") this.permissions.grant(req);
      return answer !== "no";
    }).catch(() => undefined);
    if (allowed === undefined) return "";
    if (!allowed) {
      lsp.turnOff(server);
      return "";
    }
    try {
      const errors = await lsp.check(edited.abs, (await ctx.peek(edited)) ?? "");
      return errors && `\n\nErrors now in ${edited.resource} (line:column):\n${errors}`;
    } catch (e) {
      lsp.turnOff(server);
      this.ui.notice(`Error checking with ${server} is off for this session: ${(e as Error).message}`);
      return "";
    }
  }

  /** Runs a helper agent to completion and returns its report. */
  private async delegate(name: string, prompt: string, signal: AbortSignal): Promise<string> {
    const { helpers = new Map<string, AgentDef>(), ctx, ...shared } = this.o;
    const def = helpers.get(name);
    if (!def) throw new Error(`There is no agent called "${name}". Available: ${[...helpers.keys()].join(", ") || "none"}`);

    if (def.model && def.fromProject && splitModel(def.model).provider !== splitModel(this.config.model).provider)
      throw new Error(`${name} is defined by this project and cannot switch to another provider (${def.model}).`);

    const total: Usage = { input: 0, cached: 0, output: 0 };
    const notices: string[] = [];
    const ui: UI = {
      delta() {},
      tool: (tool, summary, diff) => this.ui.tool(`${name} > ${tool}`, summary, diff),
      toolResult() {},
      notice: (text) => void notices.push(text),
      usage(u) {
        total.input += u.input;
        total.cached += u.cached;
        total.output += u.output;
      },
      approve: (...args) => this.ui.approve(...args),
    };
    const session = Session.temporary(ctx.workspace, await buildSystemPrompt(ctx.workspace, { helper: def }));
    const config = { ...this.config, ...(def.model && { model: def.model }) };
    const helper = new Agent({ ...shared, session, config, ctx: ctx.fork(), ui }, { tools: def.tools, gate: this.gate });
    try {
      const finished = await helper.send(prompt, signal);
      const last = session.data.messages.findLast((m) => m.role === "assistant")?.content;
      const report = Array.isArray(last) ? last.flatMap((b) => (b.type === "text" ? b.text : [])).join("\n") : last;
      if (!finished) throw new Error(`${name} did not finish. ${notices.join(" ")}\n${report ?? ""}`.trim());
      return report || "(The agent finished without a report.)";
    } finally {
      this.ui.usage(total, name);
    }
  }
}
