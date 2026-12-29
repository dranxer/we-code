import assert from "node:assert/strict";
import { test } from "node:test";
import { Cache } from "./src/cache.js";

test("ttl", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const c = new Cache();
  c.set("a", 1, 50);
  c.set("b", 2);
  assert.equal(c.get("a"), 1);
  t.mock.timers.tick(49);
  assert.equal(c.has("a"), true);
  t.mock.timers.tick(2);
  assert.equal(c.size, 1);
  assert.equal(c.has("a"), false);
  assert.equal(c.get("a"), undefined);
  t.mock.timers.tick(1e9);
  assert.equal(c.get("b"), 2);
  c.set("a", 3, 10);
  c.set("a", 4);
  t.mock.timers.tick(20);
  assert.equal(c.get("a"), 4);
});
