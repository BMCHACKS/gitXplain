import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDatabase } from "../src/db/database.js";
import { runGit } from "../src/git/commands.js";
import { indexRepository } from "../src/git/index-repository.js";
import { callLlm } from "../src/llm/client.js";
import {
  buildChatContext,
  buildSystemPrompt,
  trimConversationHistory,
} from "../src/llm/context.js";

test("callLlm handles success, model override, and error statuses", async () => {
  const result = await callLlm({
    messages: [{ role: "user", content: "Hello" }],
    model: "custom-routed-model",
    config: { baseUrl: "https://api.groq.com/openai/v1", apiKey: "test-key", model: "default-model" },
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://api.groq.com/openai/v1/chat/completions");
      const body = JSON.parse(init.body);
      assert.equal(body.model, "custom-routed-model");
      return new Response(JSON.stringify({
        model: body.model,
        choices: [{ message: { content: "Answer grounded in evidence." } }],
      }), { status: 200 });
    },
  });
  assert.equal(result.content, "Answer grounded in evidence.");
  assert.equal(result.model, "custom-routed-model");

  await assert.rejects(
    () => callLlm({
      messages: [{ role: "user", content: "Hello" }],
      config: { baseUrl: "https://api.groq.com/openai/v1", apiKey: "bad", model: "m" },
      fetchImpl: async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
    }),
    (err) => err.code === "LLM_AUTH_ERROR" && err.status === 502,
  );

  await assert.rejects(
    () => callLlm({
      messages: [{ role: "user", content: "Hello" }],
      config: { baseUrl: "https://api.groq.com/openai/v1", apiKey: "k", model: "m" },
      fetchImpl: async () => new Response(JSON.stringify({ error: "rate" }), { status: 429 }),
    }),
    (err) => err.code === "LLM_RATE_LIMITED" && err.status === 429,
  );
});

test("trimConversationHistory sanitizes roles and enforces sliding window", () => {
  const history = [
    { role: "system", content: "ignore me" },
    { role: "user", content: "   " },
    ...Array.from({ length: 16 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `Turn ${i}`,
    })),
  ];
  const trimmed = trimConversationHistory(history);
  assert.equal(trimmed.length, 12);
  assert.equal(trimmed[0].content, "Turn 4");
  assert.equal(trimmed.at(-1).content, "Turn 15");
});

test("buildChatContext dynamically retrieves commit diffs, module dependencies, and code snippets", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "gitxplain-llm-"));
  const worktree = path.join(root, "work");
  const reposDir = path.join(root, "repos");
  const repoId = "a".repeat(32);
  const bareDir = path.join(reposDir, repoId);
  const dbPath = path.join(root, "gitxplain.sqlite");

  try {
    await mkdir(path.join(worktree, "auth"), { recursive: true });
    await mkdir(path.join(worktree, "api"), { recursive: true });
    await mkdir(reposDir, { recursive: true });

    const gitEnv = {
      GIT_AUTHOR_NAME: "Tester",
      GIT_AUTHOR_EMAIL: "tester@example.com",
      GIT_COMMITTER_NAME: "Tester",
      GIT_COMMITTER_EMAIL: "tester@example.com",
    };

    await runGit(["init", "-b", "main", worktree]);
    await writeFile(
      path.join(worktree, "auth", "token.js"),
      "export function verifyToken(token) {\n  return token.startsWith('gx_');\n}\n",
    );
    await writeFile(
      path.join(worktree, "api", "handler.js"),
      "import { verifyToken } from '../auth/token.js';\nexport function handle(req) {\n  return verifyToken(req.token);\n}\n",
    );
    await runGit(["-C", worktree, "add", "."]);
    await runGit(["-C", worktree, "commit", "-m", "Add token verification and handler"], { env: gitEnv });
    const { stdout: headHashRaw } = await runGit(["-C", worktree, "rev-parse", "HEAD"]);
    const headHash = headHashRaw.trim();

    await runGit(["clone", "--bare", worktree, bareDir]);

    const database = createDatabase(dbPath);
    const repository = {
      id: repoId,
      owner: "octo",
      name: "demo",
      url: "https://github.com/octo/demo",
    };
    const summary = {
      defaultBranch: "main",
      repositoryBytes: 4096,
      branches: [{ name: "main", commitCount: 1, headHash }],
    };
    await indexRepository(database, repository, reposDir, summary);

    const storedRepo = database.prepare("SELECT * FROM repositories WHERE id = ?").get(repoId);

    const commitContext = await buildChatContext({
      database,
      repository: storedRepo,
      repositoriesDirectory: reposDir,
      question: "What did this commit change?",
      selection: { commitHash: headHash },
    });
    assert.match(commitContext, new RegExp(headHash.slice(0, 7)));
    assert.match(commitContext, /Branches: main/);
    assert.match(commitContext, /auth\/token\.js/);
    assert.match(commitContext, /verifyToken/);

    const keywordContext = await buildChatContext({
      database,
      repository: storedRepo,
      repositoriesDirectory: reposDir,
      question: "How does verifyToken work?",
    });
    assert.match(keywordContext, /auth\/token\.js/);
    assert.match(keywordContext, /token\.startsWith\('gx_'\)/);

    const prompt = buildSystemPrompt(keywordContext);
    assert.match(prompt, /Commit info/);
    assert.match(prompt, /Cite exact short commit hashes/);
    assert.match(prompt, /explicitly state what is missing/);

    database.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
