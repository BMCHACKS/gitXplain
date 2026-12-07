import test from "node:test";
import assert from "node:assert/strict";
import { createIsolatedGitEnvironment } from "../src/git/commands.js";

test("isolated Git environment removes inherited credential prompts and config", () => {
  const variables = [
    "GIT_ASKPASS",
    "GIT_ASKPASS_REQUIRE",
    "SSH_ASKPASS",
    "VSCODE_GIT_ASKPASS_NODE",
    "VSCODE_GIT_ASKPASS_MAIN",
    "VSCODE_GIT_ASKPASS_EXTRA_ARGS",
    "GIT_CONFIG_COUNT",
    "GIT_DIR",
  ];
  const previous = new Map(variables.map((key) => [key, process.env[key]]));
  try {
    for (const key of variables) process.env[key] = "unexpected-value";
    const environment = createIsolatedGitEnvironment("isolated-git.config");
    for (const key of variables) assert.equal(environment[key], undefined);
    assert.equal(environment.GIT_TERMINAL_PROMPT, "0");
    assert.equal(environment.GIT_CONFIG_GLOBAL, "isolated-git.config");
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
