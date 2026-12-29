import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { estimateCost, formatCost, priceFor } from "../src/cost.ts";
import { Models } from "../src/models.ts";
import { toChat } from "../src/openai.ts";
import { Permissions } from "../src/permissions.ts";
import { childEnv } from "../src/process.ts";
import { Session } from "../src/session.ts";
import { readTool } from "../src/tools/files.ts";
import { globTool, grepTool } from "../src/tools/search.ts";
import { Store } from "../src/ui/store.ts";
import { calls, done, setup } from "./helpers.ts";

test("doom-loop detection stops 3 identical consecutive tool calls", async () => {
  const s = await setup([
    calls(["read", { path: "missing.txt", offset: 1 }]),
    calls(["read", { offset: 1, path: "missing.txt" }]),
    calls(["read", { path: "missing.txt", offset: 1 }]),
    calls(["read", { path: "other.txt" }]),
    done,
  ]);
  await writeFile(path.join(s.base, "other.txt"), "hello");
  assert.equal(await s.send(), true);
  const r = s.results();
  assert.match(r[0]!, /ENOENT/);
  assert.match(r[1]!, /ENOENT/);
  assert.match(r[2]!, /Stopped repeating the exact same "read" call \(3 times in a row\)/);
  assert.match(r[3]!, /1\| hello/);
});

test("read-only tools are marked parallel for concurrent batch execution", () => {
  assert.equal(readTool.parallel, true);
  assert.equal(globTool.parallel, true);
  assert.equal(grepTool.parallel, true);
});

test("shell deny rules catch commands inside $(), backticks, and subshells", () => {
  const p = new Permissions([
    { action: "shell", resource: "rm *", effect: "deny" },
    { action: "shell", resource: "git push*", effect: "deny" },
  ]);
  p.grantAll("shell");
  for (const cmd of [
    "echo $(rm -rf /)",
    "echo `rm -rf /`",
    "(rm -rf tmp)",
    "echo $(ls && git push origin main)",
    "ls\rrm -rf .",
  ]) {
    assert.equal(p.check({ action: "shell", resource: cmd }), "deny", cmd);
    assert.equal(p.check({ action: "unsandboxed", resource: cmd }), "deny", `unsandboxed: ${cmd}`);
  }
  assert.equal(p.check({ action: "shell", resource: "echo hello" }), "allow");
});

test("Session.list skips corrupted session files instead of crashing", async () => {
  const s = await setup([done]);
  await s.send("valid session");
  const dir = path.join(s.home, ".local/share/wecode/sessions", createHash("sha256").update(s.base).digest("hex").slice(0, 16));
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "9999-corrupt.json"), "{not valid json");
  await writeFile(path.join(dir, "9998-empty.json"), "{}");
  const list = await Session.list(s.base, s.home);
  assert.equal(list.length, 1);
  assert.equal(list[0]!.title, "valid session");
});

test("toChat handles structured array tool_result content safely", () => {
  const messages = toChat("sys", [
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "line 1" }, { type: "text", text: "line 2" }] },
      ],
    },
  ]);
  assert.deepEqual(messages[1], { role: "tool", tool_call_id: "t1", content: "line 1\nline 2" });
});

test("cost estimation and Store cumulative totals track main and helper usage", () => {
  assert.deepEqual(priceFor("ollama/qwen2.5-coder"), { input: 0, cacheRead: 0, output: 0 });
  assert.equal(priceFor("custom/unknown-model"), undefined);
  // 1M input (500k cached, 500k uncached) + 100k output on claude-sonnet:
  // (0.5 * 3) + (0.5 * 0.3) + (0.1 * 15) = 1.5 + 0.15 + 1.5 = $3.15
  const cost = estimateCost("claude-sonnet-4-5", { input: 1_000_000, cached: 500_000, output: 100_000 });
  assert.ok(cost !== undefined && Math.abs(cost - 3.15) < 1e-6);
  assert.equal(formatCost(0), "$0.00");
  assert.equal(formatCost(0.0025), "$0.0025");
  assert.equal(formatCost(3.15), "$3.15");

  const store = new Store("claude-sonnet-4-5", "build");
  store.ui.usage({ input: 10_000, cached: 8_000, output: 1_000 });
  store.ui.usage({ input: 5_000, cached: 0, output: 500 }, "explore");
  assert.deepEqual(store.state.context, { input: 10_000, cached: 8_000, output: 1_000 });
  assert.equal(store.state.totals.input, 15_000);
  assert.equal(store.state.totals.cached, 8_000);
  assert.equal(store.state.totals.output, 1_500);
  assert.deepEqual(store.state.totals.helpers, { input: 5_000, cached: 0, output: 500 });
  assert.ok(store.state.totals.cost !== undefined && store.state.totals.cost > 0);

  store.push({ kind: "info", text: "hello" });
  assert.equal(store.state.items.length, 1);
  store.clear();
  assert.equal(store.state.items.length, 0);
  assert.equal(store.state.live, undefined);
});

test("built-in gemini provider hides GEMINI_API_KEY from shell commands and has pricing", () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  new Models();
  assert.equal(childEnv().GEMINI_API_KEY, undefined);
  assert.deepEqual(priceFor("gemini/gemini-2.5-flash"), { input: 0.3, cacheRead: 0.075, output: 2.5 });
  assert.deepEqual(priceFor("gemini/gemini-2.5-pro"), { input: 1.25, cacheRead: 0.31, output: 10 });
});

test("toChat preserves Gemini thought_signature extra_content on tool calls", () => {
  const sig = { google: { thought_signature: "EpoECpcEARFNMg==" } };
  const messages = toChat("sys", [
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "c1", name: "grep", input: { pattern: "we-code" }, extra_content: sig } as never],
    },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "c1", content: "README.md:1:# we-code" }],
    },
  ]);
  const assistant = messages[1] as { tool_calls?: Array<{ extra_content?: unknown }> };
  assert.deepEqual(assistant.tool_calls?.[0]?.extra_content, sig);
});
