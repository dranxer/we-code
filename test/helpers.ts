import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Agent, type Answer, type UI } from "../src/agent.ts";
import { loadAgents } from "../src/agents.ts";
import { LanguageServers } from "../src/lsp.ts";
import { Permissions, type Rule } from "../src/permissions.ts";
import type { Message, ModelRequest, Provider, Reply } from "../src/provider.ts";
import { Session } from "../src/session.ts";
import { TOOLS } from "../src/tools/index.ts";
import { ToolContext, type Tool } from "../src/tools/tool.ts";

export type Call = [name: string, input: unknown];
let ids = 0;
export const calls = (...list: Call[]): Partial<Reply> => ({
  stop_reason: "tool_use",
  content: list.map(([name, input]) => ({ type: "tool_use", id: `t${++ids}`, name, input })) as Reply["content"],
});
export const done: Partial<Reply> = { stop_reason: "end_turn", content: [{ type: "text", text: "ok", citations: null }] };

export async function setup(replies: Partial<Reply>[], o: { answer?: Answer; rules?: Rule[]; provider?: Pick<Provider, "stream">; lsp?: boolean; tools?: Tool[] } = {}) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "wecode-")));
  const permissions = new Permissions(o.rules);
  const ctx = new ToolContext(base, (resource) => permissions.check({ action: "read", resource }) === "allow");
  const asked: string[] = [];
  const notices: string[] = [];
  const requests: ModelRequest[] = [];
  const ui: UI = {
    delta() {}, tool() {}, toolResult() {}, usage() {},
    notice: (t) => void notices.push(t),
    approve: async (r) => (asked.push(`${r.action} ${r.resource}`), o.answer ?? "once"),
  };
  const scripted = async (req: ModelRequest) => {
    requests.push(structuredClone({ ...req, signal: undefined }) as unknown as ModelRequest);
    const next = replies.shift();
    if (!next) throw new Error("no more replies");
    return { usage: {}, ...next } as Reply;
  };
  const provider: Provider = { listModels: async () => [], stream: o.provider?.stream.bind(o.provider) ?? scripted };
  const home = path.join(base, ".home");
  const session = Session.create(base, "sys", home);
  const lsp = new LanguageServers(base);
  const agent = new Agent({ session, config: { model: "m", effort: "high" }, provider, permissions, ctx, ui, helpers: await loadAgents(base, home), ...(o.lsp && { lsp }), ...(o.tools && { tools: [...TOOLS, ...o.tools] }) });
  const results = () => session.data.messages.flatMap((m: Message) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === "tool_result").map((b) => String(b.content));
  return { base, home, permissions, ctx, asked, notices, lsp, requests, session, agent, results, send: (t = "go") => agent.send(t, new AbortController().signal) };
}
