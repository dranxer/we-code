import assert from "node:assert/strict";
import { test } from "node:test";
import { page, pageCount } from "./src/paginate.js";

test("pages", () => {
  assert.equal(pageCount(5, 2), 3);
  assert.equal(pageCount(4, 2), 2);
  assert.equal(pageCount(0, 2), 0);
  assert.deepEqual(page([1, 2, 3, 4, 5], 3, 2), [5]);
  assert.deepEqual(page([1, 2, 3, 4], 3, 2), []);
});
