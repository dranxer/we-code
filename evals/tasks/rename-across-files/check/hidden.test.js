import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import * as api from "./src/index.js";

test("renamed everywhere", () => {
  assert.equal(api.findUserById(1).name, "Ana");
  assert.equal(api.greet(1), "Hello Ana");
  assert.equal(api.greet(2), "Hello stranger");
  for (const f of ["README.md", "src/users.js", "src/greet.js", "src/index.js"]) assert.doesNotMatch(readFileSync(f, "utf8"), /getUser/);
  assert.match(readFileSync("README.md", "utf8"), /findUserById/);
});
