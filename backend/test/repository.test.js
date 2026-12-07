import test from "node:test";
import assert from "node:assert/strict";
import { branchTipsMatch, parseRepositoryUrl } from "../src/git/clone.js";

test("accepts HTTPS GitHub repository URLs with optional .git", () => {
  const result = parseRepositoryUrl("https://github.com/Owner/Project.git");
  assert.equal(result.url, "https://github.com/owner/project");
  assert.equal(result.cloneUrl, "https://github.com/owner/project.git");
  assert.match(result.id, /^[a-f0-9]{32}$/);
  assert.equal(parseRepositoryUrl("https://GITHUB.com/OWNER/PROJECT/").id, result.id);
});

test("rejects hosts, schemes, credentials, query strings, and extra path segments", () => {
  for (const input of [
    "http://github.com/owner/project",
    "https://github.com.evil.example/owner/project",
    "https://user@github.com/owner/project",
    "https://github.com/owner/project?redirect=elsewhere",
    "https://github.com/owner/project/tree/main",
  ]) {
    assert.throws(() => parseRepositoryUrl(input), { code: "INVALID_URL" });
  }
});

test("matches cached branch tips only when every remote ref is unchanged", () => {
  const cached = [
    { name: "main", head_hash: "a".repeat(40) },
    { name: "feature", head_hash: "b".repeat(40) },
  ];
  assert.equal(branchTipsMatch(new Map([
    ["main", "a".repeat(40)],
    ["feature", "b".repeat(40)],
  ]), cached), true);
  assert.equal(branchTipsMatch(new Map([
    ["main", "c".repeat(40)],
    ["feature", "b".repeat(40)],
  ]), cached), false);
  assert.equal(branchTipsMatch(new Map([["main", "a".repeat(40)]]), cached), false);
});
