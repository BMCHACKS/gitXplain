import test from "node:test";
import assert from "node:assert/strict";
import { parseRepositoryUrl } from "../src/git/clone.js";

test("accepts HTTPS GitHub repository URLs with optional .git", () => {
  const result = parseRepositoryUrl("https://github.com/Owner/Project.git");
  assert.equal(result.url, "https://github.com/owner/project");
  assert.equal(result.cloneUrl, "https://github.com/owner/project.git");
  assert.match(result.id, /^[a-f0-9]{32}$/);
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
