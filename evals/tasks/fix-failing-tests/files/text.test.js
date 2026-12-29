import assert from "node:assert/strict";
import { test } from "node:test";
import { slugify, truncate } from "./src/text.js";

test("slugify", () => {
  assert.equal(slugify("Hello Big World"), "hello-big-world");
  assert.equal(slugify("  Crème brûlée!  "), "creme-brulee");
});

test("truncate never returns more than max characters", () => {
  assert.equal(truncate("abcdef", 4), "abc…");
  assert.equal(truncate("abcd", 4), "abcd");
});
