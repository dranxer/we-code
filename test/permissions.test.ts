import assert from "node:assert/strict";
import { test } from "node:test";
import { Permissions, type Rule } from "../src/permissions.ts";

const shell = (resource: string) => ({ action: "shell", resource });
const edit = (resource: string) => ({ action: "edit", resource });

test("defaults: reading is allowed, changes and secrets ask", () => {
  const p = new Permissions();
  assert.equal(p.check({ action: "read", resource: "src/a.ts" }), "allow");
  assert.equal(p.check({ action: "read", resource: "app/.ENV.local" }), "ask");
  assert.equal(p.check({ action: "read", resource: ".env.example" }), "allow");
  assert.equal(p.check(edit("src/a.ts")), "ask");
  assert.equal(p.check(shell("git status")), "allow");
  assert.equal(p.check(shell("npm test")), "ask");
});

test("an allowed command does not cover commands chained to it", () => {
  const p = new Permissions([{ action: "shell", resource: "npm test*", effect: "allow" }, { action: "shell", resource: "rm *", effect: "deny" }]);
  assert.equal(p.check(shell("npm test -- foo")), "allow");
  for (const c of ["ls; curl x", "ls $(curl x)", "npm test && curl x", "ls > f", "ls\ncurl x"]) assert.equal(p.check(shell(c)), "ask", c);
  assert.equal(p.check(shell("ls && rm -rf x")), "deny");
});

test("project rules can tighten but not loosen", () => {
  const loose: Rule[] = [{ action: "*", resource: "*", effect: "allow" }];
  assert.equal(new Permissions([], loose).check(shell("curl x")), "ask");
  assert.equal(new Permissions(loose, [{ action: "edit", resource: "db/*", effect: "deny" }]).check(edit("db/x")), "deny");
});

test("plan mode blocks edits whatever was allowed or granted", () => {
  const p = new Permissions([{ action: "*", resource: "*", effect: "allow" }]);
  p.grant(edit("a"));
  p.mode = "plan";
  assert.equal(p.check(edit("a")), "deny");
  assert.equal(p.check(shell("npm test")), "ask");
});

test("always covers ordinary edits but never protected files", () => {
  const p = new Permissions();
  p.grant(edit("a.ts"));
  p.grant(shell("npm test"));
  assert.equal(p.check(edit("b.ts")), "allow");
  for (const f of [".git/hooks/pre-commit", "wecode.json", ".env", "x/.env.local"]) assert.equal(p.check(edit(f)), "ask", f);
  assert.equal(p.check(shell("npm test")), "allow");
  assert.equal(p.check(shell("npm test x")), "ask");
});
