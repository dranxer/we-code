import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { connectAll } from "../src/mcp.ts";
import { Models, splitModel } from "../src/models.ts";
import { toChat } from "../src/openai.ts";
import { Permissions } from "../src/permissions.ts";
import { childEnv, run } from "../src/process.ts";
import type { Delta, ModelRequest } from "../src/provider.ts";
import { createSandbox } from "../src/sandbox.ts";
import { calls, done, setup } from "./helpers.ts";

const request = (model: string, signal = new AbortController().signal): ModelRequest => ({
  model, effort: "high", system: "sys", signal,
  messages: [{ role: "user", content: "hi" }],
  tools: [{ name: "read", description: "d", input_schema: { type: "object" } }],
});

test("history converts to chat messages, leaving out reasoning", () => {
  assert.deepEqual(toChat("sys", [
    { role: "user", content: [{ type: "text", text: "go" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "s" }, { type: "text", text: "ok" }, { type: "tool_use", id: "1", name: "read", input: { path: "a" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "data" }] },
  ]), [
    { role: "system", content: "sys" },
    { role: "user", content: "go" },
    { role: "assistant", content: "ok", tool_calls: [{ id: "1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } }] },
    { role: "tool", tool_call_id: "1", content: "data" },
  ]);
});

test("a chat completions stream becomes a reply, and the key stays with its provider", async () => {
  const seen: { auth: string | undefined; body: any }[] = [];
  let args = '{"path":"a.txt"}';
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    seen.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: object, finish_reason: string | null = null) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    send({ reasoning: "hm" });
    send({ content: "let me look" });
    send({ tool_calls: [{ index: 0, id: "c.1", function: { name: "read", arguments: args.slice(0, 5) }, extra_content: { google: { thought_signature: "sig123" } } }] });
    send({ tool_calls: [{ index: 0, function: { arguments: args.slice(5) } }] });
    send({}, "stop");
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.MY_KEY = "k1";
  try {
    const models = new Models({ mine: { baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKeyEnv: "MY_KEY" } });
    const deltas: Delta[] = [];
    const reply = await models.stream(request("mine/org/some-model"), (d) => deltas.push(d));
    assert.equal(seen[0]!.auth, "Bearer k1");
    assert.equal(seen[0]!.body.model, "org/some-model");
    assert.equal(reply.stop_reason, "tool_use");
    assert.deepEqual(reply.content, [{ type: "text", text: "let me look" }, { type: "tool_use", id: "c_1", name: "read", input: { path: "a.txt" }, extra_content: { google: { thought_signature: "sig123" } } }]);
    assert.deepEqual(reply.usage, { input_tokens: 6, cache_read_input_tokens: 4, output_tokens: 3 });
    assert.deepEqual(deltas.map((d) => d.type), ["thinking", "text"]);
    assert.equal(childEnv().MY_KEY, undefined);
    args = '{"path":';
    await assert.rejects(models.stream(request("mine/x"), () => {}), /not valid JSON/);
    await assert.rejects(models.stream(request("nope/x"), () => {}), /Unknown provider "nope"/);
  } finally {
    server.close();
  }
  assert.deepEqual(splitModel("claude-opus-5-6"), { provider: "anthropic", id: "claude-opus-5-6" });
});

test("a project cannot add servers, turn off the sandbox or change provider", async () => {
  const s = await setup([]);
  for (const [config, error] of [[{ mcp: {} }, /mcp/], [{ sandbox: { enabled: false } }, /sandbox/], [{ providers: {} }, /providers/], [{ model: "openrouter/x" }, /cannot change the provider/]] as const) {
    await writeFile(path.join(s.base, "wecode.json"), JSON.stringify(config));
    await assert.rejects(loadConfig(s.base, s.home), error);
  }
  await writeFile(path.join(s.base, "wecode.json"), '{"model":"claude-sonnet-5-6"}');
  assert.equal((await loadConfig(s.base, s.home)).model, "claude-sonnet-5-6");
});

test("tools from a real MCP server can be listed, approved and called", async () => {
  process.env.ANTHROPIC_API_KEY ??= "secret";
  process.env.TEST_TOKEN = "t1";
  const mcp = await connectAll({
    demo: { command: process.execPath, args: [path.resolve("test/mcp-server.ts")], env: { TOKEN: "$TEST_TOKEN" } },
    missing: { command: "/no/such/program" },
  }, process.cwd());
  try {
    assert.deepEqual(mcp.tools.map((t) => t.name), ["demo__fail", "demo__greet"]);
    assert.equal(mcp.problems.length, 1);
    const s = await setup([calls(["demo__greet", { name: "Bo" }], ["demo__fail", {}]), done], { tools: mcp.tools });
    await s.send();
    assert.deepEqual(s.results(), ["Hello Bo. token=t1 key=undefined", "broken on purpose"]);
    assert.deepEqual(s.asked, ["mcp demo__greet", "mcp demo__fail"]);
    assert.deepEqual((s.requests[0]!.tools.find((t) => t.name === "demo__greet")!.input_schema as any).required, ["name"]);
  } finally {
    await mcp.close();
  }
});

test("leaving the sandbox always asks, and shell deny rules still hold", () => {
  const p = new Permissions([{ action: "shell", resource: "*", effect: "allow" }, { action: "shell", resource: "rm *", effect: "deny" }]);
  assert.equal(p.check({ action: "shell", resource: "git push" }), "allow");
  assert.equal(p.check({ action: "unsandboxed", resource: "git push" }), "ask");
  assert.equal(p.check({ action: "unsandboxed", resource: "x && rm -rf y" }), "deny");
  p.grant({ action: "unsandboxed", resource: "git push" });
  assert.equal(p.check({ action: "unsandboxed", resource: "git push" }), "allow");
  p.mode = "plan";
  assert.equal(p.check({ action: "unsandboxed", resource: "git push" }), "ask");
});

test("the sandbox limits writes, secrets and network", async (t) => {
  // Not under the temporary folder, which is always writable.
  const home = await realpath(await mkdtemp(path.join(homedir(), ".wecode-test-")));
  const { rm } = await import("node:fs/promises");
  t.after(() => rm(home, { recursive: true, force: true }));
  const ws = path.join(home, "project");
  await mkdir(path.join(ws, ".git/hooks"), { recursive: true });
  await mkdir(path.join(home, ".ssh"));
  await writeFile(path.join(home, ".ssh/id"), "PRIVATE");
  await writeFile(path.join(ws, ".git/config"), "original");
  await writeFile(path.join(ws, "wecode.json"), "{}");
  const sandbox = await createSandbox(ws, { network: false }, home);
  if (!sandbox) {
    // In CI the sandbox must work, so that these checks cannot be skipped by accident.
    assert.ok(!process.env.REQUIRE_SANDBOX, "no sandbox available");
    return t.skip("no sandbox on this system");
  }
  const sh = async (command: string) => {
    const [file, args] = sandbox.wrap(command);
    return run(file, args, { cwd: ws, timeoutMs: 15_000 });
  };
  assert.equal((await sh("echo ok > a.txt && cat a.txt && git --version > /dev/null")).output, "ok\n");
  assert.equal((await sh("echo x > /tmp/wecode-sandbox-test && rm /tmp/wecode-sandbox-test")).code, 0);
  for (const c of [
    `echo x > ${home}/outside`, `ln -s ${home} link && echo x > link/outside`, "echo x > .git/config", "echo x > .git/hooks/pre-commit",
    "echo x > wecode.json", "mv .git old", "rm -rf .git/config", `cat ${home}/.ssh/id | grep PRIVATE`,
    "curl -sS -m 5 https://example.com || wget -T 5 -qO- https://example.com",
  ]) assert.notEqual((await sh(c)).code, 0, c);
  assert.equal((await sh("echo x > .git/index && cat .git/config")).output, "original");
  assert.equal(existsSync(path.join(home, "outside")), false);
  assert.equal(await createSandbox(ws, { enabled: false }, home), undefined);

  const s = await setup([calls(["shell", { command: `echo x > ${home}/outside` }], ["shell", { command: "echo free", outside_sandbox: true }]), done]);
  s.ctx.sandbox = sandbox;
  await s.send();
  assert.match(s.results()[0]!, /sandbox may have blocked/);
  assert.match(s.results()[1]!, /free/);
  assert.deepEqual(s.asked.map((a) => a.split(" ")[0]), ["shell", "unsandboxed"]);
});
