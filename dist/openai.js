import OpenAI from "openai";
import { BrokenReplyError } from "./provider.js";
/** History is kept in Claude's format; this turns it into chat completion messages. */
export function toChat(system, messages) {
    const out = [{ role: "system", content: system }];
    for (const m of messages) {
        const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content ?? []);
        const text = blocks.flatMap((b) => (b.type === "text" ? b.text : b.type === "compaction" ? (b.content ?? []) : [])).join("\n\n");
        if (m.role === "assistant") {
            const calls = blocks.flatMap((b) => {
                if (b.type !== "tool_use")
                    return [];
                const extra = b.extra_content;
                return [{
                        id: b.id,
                        type: "function",
                        function: { name: b.name, arguments: JSON.stringify(b.input) },
                        ...(extra !== undefined ? { extra_content: extra } : {}),
                    }];
            });
            if (text || calls.length)
                out.push({ role: "assistant", content: text || null, ...(calls.length && { tool_calls: calls }) });
        }
        else {
            for (const b of blocks) {
                if (b.type !== "tool_result")
                    continue;
                const content = typeof b.content === "string"
                    ? b.content
                    : Array.isArray(b.content)
                        ? b.content.map((p) => (p.type === "text" ? p.text : `[${p.type}]`)).join("\n")
                        : String(b.content ?? "");
                out.push({ role: "tool", tool_call_id: b.tool_use_id, content });
            }
            if (text)
                out.push({ role: "user", content: text });
        }
    }
    return out;
}
const STOP = { stop: "end_turn", length: "max_tokens", content_filter: "refusal" };
/** Any service that offers OpenAI's chat completions API: OpenAI, OpenRouter, Ollama, LM Studio and others. */
export class OpenAIProvider {
    client;
    constructor(client) {
        this.client = client;
    }
    async listModels() {
        const ids = [];
        for await (const m of this.client.models.list())
            ids.push(m.id);
        return ids;
    }
    async stream(req, onDelta) {
        const stream = await this.client.chat.completions.create({
            model: req.model,
            stream: true,
            stream_options: { include_usage: true },
            messages: toChat(req.system, req.messages),
            ...(req.tools.length ? { tools: req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.input_schema } })) } : {}),
        }, { signal: req.signal });
        let text = "";
        let finish;
        let usage;
        const calls = new Map();
        try {
            for await (const chunk of stream) {
                usage = chunk.usage ?? usage;
                const choice = chunk.choices[0];
                if (!choice)
                    continue;
                finish = choice.finish_reason ?? finish;
                const delta = choice.delta;
                const thinking = delta.reasoning_content ?? delta.reasoning;
                if (thinking)
                    onDelta({ type: "thinking", text: thinking });
                if (delta.content) {
                    text += delta.content;
                    onDelta({ type: "text", text: delta.content });
                }
                for (const part of delta.tool_calls ?? []) {
                    const call = calls.get(part.index) ?? { id: "", name: "", args: "" };
                    call.id ||= part.id ?? "";
                    call.name += part.function?.name ?? "";
                    call.args += part.function?.arguments ?? "";
                    const extra = part.extra_content;
                    if (extra !== undefined)
                        call.extra = extra;
                    calls.set(part.index, call);
                }
            }
        }
        catch (e) {
            if (req.signal.aborted || e instanceof OpenAI.APIError)
                throw e;
            throw new BrokenReplyError("The reply broke off.", { cause: e });
        }
        // The SDK ends an aborted stream quietly.
        req.signal.throwIfAborted();
        if (!finish)
            throw new BrokenReplyError("The reply broke off.");
        const cutOff = finish === "length";
        const toolUses = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c], i) => {
            let input = {};
            try {
                if (c.args.trim())
                    input = JSON.parse(c.args);
            }
            catch (e) {
                if (!cutOff)
                    throw new BrokenReplyError("A tool call was not valid JSON.", { cause: e });
            }
            return {
                type: "tool_use",
                id: c.id.replace(/[^\w-]/g, "_") || `call_${Date.now()}_${i}`,
                name: c.name,
                input,
                ...(c.extra !== undefined ? { extra_content: c.extra } : {}),
            };
        });
        const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
        return {
            // Some servers report "stop" even when the reply contains tool calls.
            stop_reason: toolUses.length && !cutOff ? "tool_use" : (STOP[finish] ?? "end_turn"),
            stop_details: null,
            content: [...(text ? [{ type: "text", text }] : []), ...toolUses],
            usage: { input_tokens: Math.max(0, (usage?.prompt_tokens ?? 0) - cached), cache_read_input_tokens: cached, output_tokens: usage?.completion_tokens ?? 0 },
        };
    }
}
