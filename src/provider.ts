import Anthropic from "@anthropic-ai/sdk";
import type { Config } from "./config.ts";

export type Message = Anthropic.Beta.Messages.BetaMessageParam;
export type Reply = Anthropic.Beta.Messages.BetaMessage;
export type ToolSpec = Anthropic.Beta.Messages.BetaTool;

export interface ModelRequest {
  model: string;
  effort: Config["effort"];
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  signal: AbortSignal;
}
export type Delta = { type: "text" | "thinking"; text: string };

/** History uses Claude's message format. An adapter for another vendor converts here. */
export interface Provider {
  stream(req: ModelRequest, onDelta: (d: Delta) => void): Promise<Reply>;
  listModels(): Promise<string[]>;
}

const FALLBACK_MODELS = /^claude-((fable|mythos)-5-[12]|fable-5|opus-5(-[56])?|sonnet-5-[56])$/;
const LEGACY_MODELS = /^claude-(haiku-4-5|sonnet-4-5|opus-4-5)/;

/** The reply started but could not be completed or parsed. Nothing was saved, so it is safe to ask again. */
export class BrokenReplyError extends Error {}

/**
 * When a second model takes over partway, the first model's thinking and tool calls
 * are void: they must not be run or sent back.
 */
export function dropAbandoned(reply: Reply): Reply {
  const last = reply.content.findLastIndex((b) => b.type === "fallback");
  if (last < 0) return reply;
  return { ...reply, content: reply.content.filter((b, i) => i >= last || b.type === "text" || b.type === "fallback" || b.type === "compaction") };
}

export class AnthropicProvider implements Provider {
  private client: Anthropic;
  constructor(client = new Anthropic()) {
    this.client = client;
  }

  async listModels(): Promise<string[]> {
    const ids: string[] = [];
    for await (const m of this.client.models.list()) ids.push(m.id);
    return ids;
  }

  async stream(req: ModelRequest, onDelta: (d: Delta) => void): Promise<Reply> {
    const modern = !LEGACY_MODELS.test(req.model);
    const fallback = FALLBACK_MODELS.test(req.model);
    const betas: string[] = [];
    if (modern) betas.push("compact-2026-01-12");
    if (fallback) betas.push("server-side-fallback-2026-07-01");

    // Strip vendor-specific fields (like Gemini's extra_content) if a session switched providers.
    const messages: Message[] = req.messages.map((m) =>
      m.role === "assistant" && Array.isArray(m.content)
        ? {
            ...m,
            content: m.content.map((b) => {
              if (b.type === "tool_use" && "extra_content" in b) {
                const { extra_content: _, ...rest } = b as typeof b & { extra_content?: unknown };
                return rest;
              }
              return b;
            }),
          }
        : m,
    );

    const stream = this.client.beta.messages.stream(
      {
        model: req.model,
        max_tokens: 64_000,
        cache_control: { type: "ephemeral" },
        system: req.system,
        messages,
        tools: req.tools,
        ...(betas.length ? { betas } : {}),
        ...(modern && {
          thinking: { type: "adaptive" as const, display: "summarized" as const },
          output_config: { effort: req.effort },
          // Long sessions are summarized by the API instead of overflowing.
          context_management: { edits: [{ type: "compact_20260112" as const }] },
        }),
        // If a safety check declines the request, the API retries on another model.
        ...(fallback && { fallbacks: "default" as const }),
      },
      { signal: req.signal },
    );
    let started = false;
    try {
      for await (const event of stream) {
        started = true;
        if (event.type !== "content_block_delta") continue;
        if (event.delta.type === "text_delta") onDelta({ type: "text", text: event.delta.text });
        else if (event.delta.type === "thinking_delta") onDelta({ type: "thinking", text: event.delta.thinking });
      }
      return dropAbandoned(await stream.finalMessage());
    } catch (e) {
      // The SDK retries failed requests itself, but not a reply that breaks off or holds invalid tool JSON.
      const apiError = e instanceof Anthropic.APIError && !(e instanceof Anthropic.APIConnectionError);
      if (started && !apiError && !req.signal.aborted) throw new BrokenReplyError("The reply broke off.", { cause: e });
      throw e;
    }
  }
}
