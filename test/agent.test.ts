import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { Agent, type Answer, type UI } from "../src/agent.ts";
import { Permissions, type Rule } from "../src/permissions.ts";
import { AnthropicProvider, dropAbandoned, type Message, type ModelRequest, type Provider, type Reply } from "../src/provider.ts";
import { Session } from "../src/session.ts";
import { ToolContext } from "../src/tools/tool.ts";

type Call = [name: string, input: unknown];
let ids = 0;
const calls = (...list: Call[]): Partial<Reply> => ({
  stop_reason: "tool_use",
  content: list.map(([name, input]) => ({ type: "tool_use", id: `t${++ids}`, name, input })) as Reply["content"],
});
const done: Partial<Reply> = { stop_reason: "end_turn", content: [{ type: "text", text: "ok", citations: null }] };

async function setup(replies: Partial<Reply>[], o: { answer?: Answer; rules?: Rule[]; provider?: Provider } = {}) {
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
  const provider: Provider = o.provider ?? {
    async stream(req) {
      requests.push(structuredClone({ ...req, signal: undefined }) as unknown as ModelRequest);
      const next = replies.shift();
      if (!next) throw new Error("no more replies");
      return { usage: {}, ...next } as Reply;
    },
  };
  const home = path.join(base, ".home");
  const session = Session.create(base, "sys", home);
  const agent = new Agent({ session, config: { model: "m", effort: "high" }, provider, permissions, ctx, ui });
  const results = () => session.data.messages.flatMap((m: Message) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === "tool_result").map((b) => String(b.content));
  return { base, home, permissions, ctx, asked, notices, requests, session, agent, results, send: (t = "go") => agent.send(t, new AbortController().signal) };
}

test("reads, edits, runs a command and finishes; undo restores", async () => {
  const s = await setup([
    calls(["read", { path: "a.txt" }]),
    calls(["edit", { path: "a.txt", old_text: "one", new_text: "$& two" }], ["write", { path: "d/new.txt", content: "n" }]),
    calls(["shell", { command: "cat a.txt" }]),
    done,
  ]);
  await writeFile(path.join(s.base, "a.txt"), "one\n");
  assert.equal(await s.send(), true);
  assert.equal(await readFile(path.join(s.base, "a.txt"), "utf8"), "$& two\n");
  assert.match(s.results().at(-1)!, /Exit code 0\n\$& two/);
  assert.deepEqual(s.asked, ["edit a.txt", "edit d/new.txt", "shell cat a.txt"]);
  assert.deepEqual((await s.ctx.undo()).restored.sort(), ["a.txt", "d/new.txt"]);
  assert.equal(await readFile(path.join(s.base, "a.txt"), "utf8"), "one\n");
  assert.equal(existsSync(path.join(s.base, "d/new.txt")), false);
});

test("refuses edits to unread or stale files, and reports bad input", async () => {
  const s = await setup([
    calls(["edit", { path: "a.txt", old_text: "one", new_text: "x" }], ["read", { path: "a.txt" }], ["shell", { command: "echo changed > a.txt" }], ["write", { path: "a.txt", content: "x" }], ["read", {}]),
    done,
  ]);
  await writeFile(path.join(s.base, "a.txt"), "one");
  await s.send();
  const r = s.results();
  assert.match(r[0]!, /Read a.txt before/);
  assert.match(r[3]!, /changed since/);
  assert.match(r[4]!, /Invalid input/);
  assert.equal(await readFile(path.join(s.base, "a.txt"), "utf8"), "changed\n");
});

test("declined and plan-mode actions do not run", async () => {
  const s = await setup([calls(["shell", { command: "touch x" }]), done, calls(["write", { path: "x", content: "" }]), done], { answer: "no" });
  await s.send();
  s.permissions.mode = "plan";
  await s.send();
  assert.equal(existsSync(path.join(s.base, "x")), false);
  assert.match(s.results()[0]!, /declined/);
  assert.match(s.results()[1]!, /Blocked/);
  assert.match(JSON.stringify(s.requests.at(-1)!.messages), /Mode: plan/);
});

test("symlinks out of the project ask for outside access; broken links fail", async () => {
  const s = await setup([calls(["write", { path: "link/f", content: "" }], ["write", { path: "broken", content: "" }]), done], { answer: "no" });
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), "outside-")));
  await symlink(outside, path.join(s.base, "link"));
  await symlink(path.join(outside, "nope"), path.join(s.base, "broken"));
  await s.send();
  assert.deepEqual(s.asked, [`external_directory ${outside}/f`]);
  assert.match(s.results()[1]!, /broken symbolic link/);
});

test("search finds code but hides files that need permission", async () => {
  const s = await setup([
    calls(["grep", { pattern: "KEY" }], ["grep", { pattern: "KEY", glob: ".env" }], ["grep", { pattern: "KEY", path: "secret.txt" }], ["glob", { pattern: "*.txt" }], ["grep", { pattern: "(" }]),
    done,
  ], { rules: [{ action: "read", resource: "secret.txt", effect: "deny" }] });
  for (const f of ["a.txt", ".env", "secret.txt"]) await writeFile(path.join(s.base, f), "KEY=1\n");
  await s.send();
  const r = s.results();
  assert.equal(r[0], "a.txt:1:KEY=1");
  assert.equal(r[1], "No matches.");
  assert.match(r[2]!, /Blocked/);
  assert.equal(r[3], "a.txt");
  assert.match(r[4]!, /regex/);
});

test("cut-off tool calls are not run", async () => {
  const s = await setup([{ ...calls(["shell", { command: "touch x" }]), stop_reason: "max_tokens" }, done]);
  await s.send();
  assert.equal(existsSync(path.join(s.base, "x")), false);
  assert.match(s.results()[0]!, /cut off/);
});

test("interrupting stops the command and still answers every call", async () => {
  const s = await setup([calls(["shell", { command: "sleep 30" }], ["shell", { command: "touch x" }])]);
  const c = new AbortController();
  setTimeout(() => c.abort(), 300);
  const start = Date.now();
  await assert.rejects(s.agent.send("go", c.signal));
  assert.ok(Date.now() - start < 5000);
  assert.deepEqual(s.results(), ["Interrupted by the user.", "Interrupted by the user."]);
  assert.equal(existsSync(path.join(s.base, "x")), false);
});

test("commands time out, shorten output and do not see API credentials", async () => {
  process.env.ANTHROPIC_TEST_SECRET = "hunter2";
  const s = await setup([
    calls(["shell", { command: "sleep 30", timeout_seconds: 1 }], ["shell", { command: "seq 1 20000" }], ["shell", { command: "env" }], ["shell", { command: "sleep 30 & echo hi" }]),
    done,
  ]);
  const start = Date.now();
  await s.send();
  assert.ok(Date.now() - start < 10_000);
  const r = s.results();
  assert.match(r[0]!, /Timed out/);
  assert.match(r[1]!, /omitted[\s\S]*20000\n$/);
  assert.doesNotMatch(r[2]!, /hunter2/);
  assert.match(r[3]!, /hi/);
});

test("a saved session resumes, with unfinished calls answered", async () => {
  const s = await setup([]);
  await s.session.append({ role: "user", content: "hi" });
  await s.session.append({ role: "assistant", content: calls(["shell", { command: "x" }]).content as never });
  const again = await Session.latest(s.base, s.home);
  assert.equal(again?.data.id, s.session.data.id);
  assert.equal(again?.data.messages.length, 3);
  assert.match(JSON.stringify(again?.data.messages[2]), /tool_result.*may or may not/);
});

test("tool calls from a model that was replaced partway are dropped", () => {
  const content = [{ type: "thinking" }, { type: "text" }, { type: "tool_use", id: "old" }, { type: "fallback" }, { type: "tool_use", id: "new" }];
  const kept = dropAbandoned({ content } as unknown as Reply).content;
  assert.deepEqual(kept.map((b) => b.type), ["text", "fallback", "tool_use"]);
  assert.equal((kept[2] as { id: string }).id, "new");
});

test("a reply that breaks off is requested again", async () => {
  let n = 0;
  const server = createServer((_req, res) => {
    n++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const start = { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } };
    res.write(`event: message_start\ndata: ${JSON.stringify(start)}\n\n`, () => (n === 1 ? res.destroy() : undefined));
    if (n === 1) return;
    for (const e of [{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }, { type: "message_stop" }]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const client = new Anthropic({ apiKey: "test", baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    const s = await setup([], { provider: new AnthropicProvider(client) });
    assert.equal(await s.send(), true);
    assert.equal(n, 2);
  } finally {
    server.close();
  }
});

test("the real SDK streams a tool call and its result over HTTP", async () => {
  const bodies: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    bodies.push(JSON.parse(raw));
    const first = bodies.length === 1;
    const block = first ? { type: "tool_use", id: "t1", name: "glob", input: {} } : { type: "text", text: "" };
    const delta = first ? { type: "input_json_delta", partial_json: '{"pattern":"*.txt"}' } : { type: "text_delta", text: "found it" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const e of [
      { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-opus-5-6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: block },
      { type: "content_block_delta", index: 0, delta },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: first ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: "message_stop" },
    ]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const client = new Anthropic({ apiKey: "test", baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    const s = await setup([], { provider: new AnthropicProvider(client) });
    s.agent.config.model = "claude-opus-5-6";
    await writeFile(path.join(s.base, "a.txt"), "");
    assert.equal(await s.send(), true);
    assert.equal(bodies[0].tools.length, 6);
    assert.equal(bodies[0].fallbacks, "default");
    assert.equal(bodies[1].messages.at(-1).content[0].content, "a.txt");
  } finally {
    server.close();
  }
});
