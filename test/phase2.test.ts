import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { parseAgent } from "../src/agents.ts";
import type { ModelRequest, Reply } from "../src/provider.ts";
import { Session } from "../src/session.ts";
import { htmlToText } from "../src/tools/web.ts";
import { calls, done, setup } from "./helpers.ts";

const say = (text: string) => ({ usage: {}, stop_reason: "end_turn", content: [{ type: "text", text }] }) as unknown as Reply;

async function serve(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

test("helpers run side by side with only their own tools, and report back", async () => {
  let running = 0;
  let peak = 0;
  const helperRequests: ModelRequest[] = [];
  const s = await setup([], {
    provider: {
      async stream(req) {
        if (req.system === "sys") {
          return req.messages.length > 1 ? say("ok") : ({ usage: {}, ...calls(["agent", { name: "explore", prompt: "one" }], ["agent", { name: "explore", prompt: "two" }], ["agent", { name: "nope", prompt: "x" }]) } as Reply);
        }
        helperRequests.push(req);
        peak = Math.max(peak, ++running);
        await new Promise((r) => setTimeout(r, 50));
        running--;
        // A helper that tries a tool it was not given.
        if (req.messages.length === 1) return { usage: {}, ...calls(["shell", { command: "touch x" }]) } as Reply;
        assert.match(JSON.stringify(req.messages.at(-1)), /Unknown tool: shell/);
        return say(`report ${/one|two/.exec(JSON.stringify(req.messages[0]))![0]}`);
      },
    },
  });
  assert.equal(await s.send(), true);
  assert.equal(peak, 2);
  assert.deepEqual(helperRequests[0]!.tools.map((t) => t.name), ["read", "glob", "grep"]);
  const r = s.results();
  assert.deepEqual(r.slice(0, 2), ["report one", "report two"]);
  assert.match(r[2]!, /no agent called "nope"/);
  assert.deepEqual(s.asked, []);
});

test("what a helper read does not count as read by the main agent", async () => {
  let turn = 0;
  const s = await setup([], {
    provider: {
      async stream(req) {
        if (req.system !== "sys") return req.messages.length > 1 ? say("read it") : ({ usage: {}, ...calls(["read", { path: "a.txt" }]) } as Reply);
        return ({ usage: {}, ...[calls(["agent", { name: "explore", prompt: "p" }]), calls(["write", { path: "a.txt", content: "new" }]), done][turn++] }) as Reply;
      },
    },
  });
  await writeFile(path.join(s.base, "a.txt"), "old");
  await s.send();
  assert.match(s.results()[1]!, /Read a.txt before/);
});

test("agent files are parsed, with clear errors", () => {
  const good = parseAgent("/x/reviewer.md", "---\ndescription: Reviews: changes\ntools: read, shell\nmodel: m1\n---\n\nBe strict.\n");
  assert.deepEqual(good, { name: "reviewer", description: "Reviews: changes", tools: ["read", "shell"], model: "m1", system: "Be strict." });
  assert.throws(() => parseAgent("x.md", "hello"), /header/);
  assert.throws(() => parseAgent("x.md", "---\ntools: read\n---\nHi"), /description/);
  assert.throws(() => parseAgent("x.md", "---\ndescription: d\ntools: agent\n---\nHi"), /unknown tools: agent/);
});

test("todo lists are shown and need no approval", async () => {
  const s = await setup([calls(["todo", { items: [{ task: "a", status: "done" }, { task: "b", status: "in_progress" }] }]), done]);
  await s.send();
  assert.equal(s.results()[0], "[x] a\n[>] b");
  assert.deepEqual(s.asked, []);
});

test("HTML becomes readable text", () => {
  const text = htmlToText(`<title>T &amp; U</title><script>if (a < b) alert("no")</script><h2>Head</h2><p>a  <b>b</b>\n c 1 < 2</p><ul><li><a href="/x?a=1&amp;b=2">link</a></li></ul><pre>x\n  y</pre><!-- no --><style>no`, "https://e.com/p");
  assert.match(text, /^T & U\n/);
  assert.match(text, /\n## Head\n/);
  assert.match(text, /a b c 1 < 2/);
  assert.match(text, /- link \(https:\/\/e\.com\/x\?a=1&b=2\)/);
  assert.match(text, /x\n  y/);
  assert.doesNotMatch(text, /no/);
  const start = Date.now();
  htmlToText("<script".repeat(300_000) + "<a href=".repeat(300_000), "https://e.com");
  assert.ok(Date.now() - start < 1000);
});

test("web pages are fetched after approval, and redirects stay on the site", async () => {
  const other = await serve((_q, r) => r.end("secret"));
  const site = await serve((q, r) => {
    if (q.url === "/away") return void r.writeHead(302, { location: `${other.url}/z` }).end();
    if (q.url === "/near") return void r.writeHead(302, { location: "/page" }).end();
    if (q.url === "/bin") return void r.writeHead(200, { "content-type": "image/png" }).end("x");
    r.writeHead(200, { "content-type": "text/html" }).end("<p>hello</p>");
  });
  try {
    const s = await setup([calls(...["/near", "/away", "/bin"].map((p) => ["webfetch", { url: site.url + p }] as [string, unknown]), ["webfetch", { url: "file:///etc/passwd" }]), done]);
    await s.send();
    const r = s.results();
    assert.match(r[0]!, /\/page\n\nhello/);
    assert.match(r[1]!, /redirects to another site/);
    assert.doesNotMatch(r[1]!, /secret/);
    assert.match(r[2]!, /image\/png/);
    assert.match(r[3]!, /http or https/);
    assert.equal(s.asked.length, 3);
  } finally {
    site.close();
    other.close();
  }
});

test("type errors from the real TypeScript server follow an edit", async () => {
  const s = await setup([
    calls(["write", { path: "b.ts", content: "export const n: number = 1;\n" }]),
    calls(["write", { path: "a.ts", content: 'import { n } from "./b.ts";\nconst s: string = n;\n' }]),
    calls(["write", { path: "b.ts", content: 'export const n: string = "1";\n' }]),
    calls(["edit", { path: "a.ts", old_text: "const s", new_text: "export const s" }]),
    done,
  ], { lsp: true });
  await symlink(path.resolve("node_modules"), path.join(s.base, "node_modules"));
  await writeFile(path.join(s.base, "tsconfig.json"), '{"compilerOptions":{"strict":true,"noEmit":true,"allowImportingTsExtensions":true,"types":[]}}');
  try {
    await s.send();
    const r = s.results();
    assert.deepEqual(s.notices, []);
    assert.equal(r[0], "Wrote b.ts");
    assert.match(r[1]!, /Errors now in a.ts[\s\S]*2:7 .*not assignable/);
    assert.equal(r[3], "Edited a.ts (1 replacement)");
    assert.equal(s.asked.filter((a) => a.startsWith("lsp")).length, 1);
  } finally {
    s.lsp.stop();
  }
});

test("a declined or broken language server never breaks edits", async () => {
  const s = await setup([calls(["write", { path: "a.ts", content: "x" }]), calls(["write", { path: "b.ts", content: "x" }]), done], { lsp: true });
  await mkdir(path.join(s.base, "node_modules/typescript/lib"), { recursive: true });
  await writeFile(path.join(s.base, "node_modules/typescript/package.json"), '{"version":"7.0.0"}');
  await writeFile(path.join(s.base, "node_modules/typescript/lib/tsc.js"), "process.exit(3)");
  await s.send();
  assert.deepEqual(s.results(), ["Wrote a.ts", "Wrote b.ts"]);
  assert.equal(s.notices.length, 1);
  assert.match(s.notices[0]!, /exited with code 3/);
});

test("sessions saved with other tools resume without old reasoning", async () => {
  const s = await setup([]);
  s.session.adoptTools("v1");
  await s.session.append({ role: "user", content: "hi" });
  await s.session.append({ role: "assistant", content: [{ type: "thinking", thinking: "", signature: "x" }, { type: "text", text: "yo" }] });
  const load = async () => (await Session.latest(s.base, s.home))!;
  const same = await load();
  same.adoptTools("v1");
  assert.match(JSON.stringify(same.data.messages), /thinking/);
  const changed = await load();
  changed.adoptTools("v2");
  assert.doesNotMatch(JSON.stringify(changed.data.messages), /thinking/);
  assert.match(JSON.stringify(changed.data.messages), /yo/);
});
