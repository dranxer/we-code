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

test("other input", () => {
  assert.equal(slugify("a -- b_c"), "a-b-c");
  assert.equal(truncate("abcdefgh", 6), "abcde…");
});
