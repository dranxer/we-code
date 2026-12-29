import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { Config } from "./config.ts";
import { isProtected, type Mode, type Permissions, type Request } from "./permissions.ts";
import { modeNote } from "./prompt.ts";
import { BrokenReplyError, type Delta, type Provider, type Reply, type ToolSpec } from "./provider.ts";
import type { Session } from "./session.ts";
import { TOOLS } from "./tools/index.ts";
import type { ToolContext } from "./tools/tool.ts";

export type Answer = "once" | "always" | "no";
export interface UI {
  delta(d: Delta): void;
  tool(name: string, summary: string): void;
  toolResult(text: string, isError: boolean): void;
  notice(text: string): void;
  usage(u: Reply["usage"]): void;
  approve(req: Request, preview: string, canAlways: boolean, signal: AbortSignal): Promise<Answer>;
}

type ToolUse = Extract<Reply["content"][number], { type: "tool_use" }>;
type ToolResult = Anthropic.Beta.Messages.BetaToolResultBlockParam;

const MAX_STEPS = 100;

const SPECS: ToolSpec[] = TOOLS.map((t) => {
  const { $schema: _, ...schema } = z.toJSONSchema(t.schema);
  return { name: t.name, description: t.description, input_schema: schema as ToolSpec["input_schema"], eager_input_streaming: true };
});

export class Agent {
  session: Session;
  readonly config: Pick<Config, "model" | "effort">;
  private provider: Provider;
  private permissions: Permissions;
  private ctx: ToolContext;
  private ui: UI;
  private announcedMode: Mode | undefined;
  private notes: string[] = [];

  constructor(o: { session: Session; config: Pick<Config, "model" | "effort">; provider: Provider; permissions: Permissions; ctx: ToolContext; ui: UI }) {
    this.session = o.session;
    this.config = o.config;
    this.provider = o.provider;
    this.permissions = o.permissions;
    this.ctx = o.ctx;
    this.ui = o.ui;
  }

  reset(session: Session): void {
    this.session = session;
    this.announcedMode = undefined;
    this.notes = [];
  }

  /** Something the model should learn with the next user message. */
  note(text: string): void {
    this.notes.push(text);
  }

  /** Runs one user turn. Returns true if the model finished it. */
  async send(prompt: string, signal: AbortSignal): Promise<boolean> {
    this.ctx.beginTurn();
    const { mode } = this.permissions;
    if (mode !== this.announcedMode) this.notes.push(modeNote(mode));
    this.announcedMode = mode;
    const text = [...this.notes, prompt].join("\n\n");
    this.notes = [];
    await this.session.append({ role: "user", content: [{ type: "text", text }] });

    for (let step = 0; step < MAX_STEPS; step++) {
      const reply = await this.request(signal);
      this.ui.usage(reply.usage);
      if (reply.stop_reason === "refusal") {
        const category = reply.stop_details?.type === "refusal" ? reply.stop_details.category : undefined;
        this.ui.notice(`The model declined this request${category ? ` (${category})` : ""}. Rephrase it, or use /new to start over.`);
        return false;
      }
      if (reply.content.length) await this.session.append({ role: "assistant", content: reply.content as Anthropic.Beta.Messages.BetaContentBlockParam[] });

      const calls = reply.content.filter((b): b is ToolUse => b.type === "tool_use");
      if (calls.length) {
        const results: ToolResult[] = [];
        for (const call of calls) {
          results.push(
            reply.stop_reason === "tool_use"
              ? await this.execute(call, signal)
              : this.result(call, "Not run: the reply was cut off. Use smaller steps.", true),
          );
        }
        await this.session.append({ role: "user", content: results });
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
        return await this.provider.stream(
          { ...this.config, system: this.session.data.system, messages: this.session.data.messages, tools: SPECS, signal },
          (d) => this.ui.delta(d),
        );
      } catch (e) {
        if (!(e instanceof BrokenReplyError) || attempt >= 2) throw e;
        this.ui.notice("The reply broke off. Trying again.");
      }
    }
  }

  private result(call: ToolUse, content: string, isError: boolean): ToolResult {
    this.ui.toolResult(content, isError);
    return { type: "tool_result", tool_use_id: call.id, content, is_error: isError };
  }

  private async execute(call: ToolUse, signal: AbortSignal): Promise<ToolResult> {
    try {
      signal.throwIfAborted();
      const tool = TOOLS.find((t) => t.name === call.name);
      if (!tool) throw new Error(`Unknown tool: ${call.name}`);
      const input = tool.schema.safeParse(call.input);
      if (!input.success) throw new Error(`Invalid input: ${z.prettifyError(input.error)}`);

      const plan = await tool.prepare(input.data, this.ctx);
      this.ui.tool(tool.name, plan.preview.split("\n")[0]!);
      const checks = plan.requests.map((req) => ({ req, effect: this.permissions.check(req) }));
      const denied = checks.find((c) => c.effect === "deny");
      if (denied) throw new Error(`Blocked by the permission rules (${denied.req.action}, ${this.permissions.mode} mode).`);
      for (const { req, effect } of checks) {
        if (effect !== "ask") continue;
        const canAlways = !isProtected(req);
        const answer = await this.ui.approve(req, plan.preview, canAlways, signal);
        if (answer === "no") throw new Error("The user declined this action.");
        if (answer === "always" && canAlways) this.permissions.grant(req);
      }
      signal.throwIfAborted();
      return this.result(call, await plan.run(signal), false);
    } catch (e) {
      const message = signal.aborted ? "Interrupted by the user." : e instanceof Error ? e.message : String(e);
      return this.result(call, message, true);
    }
  }
}
