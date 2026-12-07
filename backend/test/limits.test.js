import test from "node:test";
import assert from "node:assert/strict";
import {
  assertBranchCount,
  assertRepositorySize,
  MAX_BRANCHES,
  MAX_REPOSITORY_BYTES,
} from "../src/git/limits.js";

test("accepts repositories at the configured branch and size limits", () => {
  assert.doesNotThrow(() => assertBranchCount(Array(MAX_BRANCHES).fill("branch")));
  assert.doesNotThrow(() => assertRepositorySize(MAX_REPOSITORY_BYTES));
});

test("rejects repositories above the configured branch and size limits", () => {
  assert.throws(
    () => assertBranchCount(Array(MAX_BRANCHES + 1).fill("branch")),
    { code: "TOO_MANY_BRANCHES" },
  );
  assert.throws(
    () => assertRepositorySize(MAX_REPOSITORY_BYTES + 1),
    { code: "REPOSITORY_TOO_LARGE" },
  );
});
