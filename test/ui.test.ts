import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { attachMentions, matchFiles, projectFiles } from "../src/mentions.ts";
import { Permissions } from "../src/permissions.ts";
import { Session } from "../src/session.ts";
import { backspace, complete, completionAt, deleteWord, EMPTY, end, home, insert, left, right } from "../src/ui/editor.ts";
import { diffLines, Store } from "../src/ui/store.ts";
import { calls, done, setup } from "./helpers.ts";

test("editing treats an emoji as one character", () => {
  let e = insert(EMPTY, "a👨‍👩‍👧b");
  e = backspace(left(e));
  assert.deepEqual(e, { text: "ab", cursor: 1 });
  assert.equal(right(e).cursor, 2);
  assert.equal(left(left(e)).cursor, 0);
  assert.equal(deleteWord(insert(EMPTY, "one two ")).text, "one ");
  const multi = { text: "ab\ncd", cursor: 4 };
  assert.equal(home(multi).cursor, 3);
  assert.equal(end({ ...multi, cursor: 0 }).cursor, 2);
  assert.equal(home({ ...multi, cursor: 0 }).cursor, 0);
});

test("completion finds @files and /commands", () => {
  const e = insert(EMPTY, "fix @src/a");
  const c = completionAt(e)!;
  assert.deepEqual(c, { kind: "file", query: "src/a", start: 5 });
  assert.equal(complete(e, c, "src/agent.ts").text, "fix @src/agent.ts ");
  assert.equal(completionAt(insert(EMPTY, "me@example"))?.kind, undefined);
  assert.equal(completionAt(insert(EMPTY, "/mo"))?.kind, "command");
  assert.equal(completionAt(insert(EMPTY, "/model x")), undefined);
  assert.deepEqual(matchFiles(["lib/agent/x.ts", "src/reagent.ts", "src/agent.ts", "z"], "agent"), ["src/agent.ts", "src/reagent.ts", "lib/agent/x.ts"]);
});

test("mentioned files are attached and count as read", async () => {
  const s = await setup([calls(["write", { path: "src/a.ts", content: "new" }]), done]);
  await mkdir(path.join(s.base, "src"));
  await writeFile(path.join(s.base, "src/a.ts"), "old");
  await writeFile(path.join(s.base, "secret"), "k");
  const p = new Permissions([{ action: "read", resource: "secret", effect: "deny" }]);
  const { text, attached } = await attachMentions("look at @src/a.ts, @secret @param and me@x.y", s.ctx, p);
  assert.deepEqual(attached, ["src/a.ts"]);
  assert.match(text, /Content of src\/a.ts:\n1\| old$/);
  await s.send(text);
  assert.equal(s.results()[0], "Wrote src/a.ts");
  assert.deepEqual((await projectFiles(s.base)).sort(), ["secret", "src/a.ts"]);
});

test("a new session forgets which files were read", async () => {
  const s = await setup([calls(["read", { path: "a" }]), done, calls(["write", { path: "a", content: "x" }]), done]);
  await writeFile(path.join(s.base, "a"), "old");
  await s.send();
  const fresh = Session.create(s.base, "sys", s.home);
  s.agent.reset(fresh);
  await s.send();
  assert.match(JSON.stringify(fresh.data.messages), /Read a before changing/);
});

test("sessions are listed by title and can be loaded", async () => {
  const s = await setup([done]);
  await s.send("fix the\n bug");
  const [first] = await Session.list(s.base, s.home);
  assert.equal(first!.title, "fix the bug");
  assert.equal((await Session.load(s.base, first!.id, s.home)).data.messages.length, 2);
});

test("the screen store keeps lines in order, shows diffs and hides control codes", async () => {
  const store = new Store("m", "build");
  const { ui } = store;
  ui.delta({ type: "thinking", text: "hm" });
  ui.delta({ type: "text", text: "one\ntw" });
  assert.equal(store.state.live?.text, "tw");
  ui.delta({ type: "text", text: "o\u001b[2J" });
  ui.tool("edit", "edit a", { before: "a\nb\n", after: "a\nc\n" });
  assert.deepEqual(store.state.items.map((i) => ("text" in i ? i.text : i.kind)), ["hm", "one", "two\u{fffd}[2J", "edit a", "diff"]);
  assert.deepEqual(diffLines("a\nb\n", "a\nc\n").map((l) => l.mark + l.text), ["@line 1", " a", "-b", "+c"]);

  const stop = new AbortController();
  const answer = ui.approve({ action: "shell", resource: "ls" }, "$ ls", true, stop.signal);
  store.state.ask!.answer("always");
  assert.equal(await answer, "always");
  const second = ui.approve({ action: "shell", resource: "ls" }, "$ ls", true, stop.signal);
  stop.abort();
  await assert.rejects(second);
  assert.equal(store.state.ask, undefined);
});
