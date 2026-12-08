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
import { resolveRepositoryReferences } from "../src/llm/references.js";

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

test("callLlm falls back to next API key when rate-limited", async () => {
  const seenAuth = [];
  const result = await callLlm({
    messages: [{ role: "user", content: "Hello" }],
    config: {
      baseUrl: "https://api.groq.com/openai/v1",
      apiKey: "key-1, key-2",
      model: "m",
    },
    fetchImpl: async (_url, init) => {
      seenAuth.push(init.headers.Authorization);
      if (init.headers.Authorization === "Bearer key-1") {
        return new Response(JSON.stringify({ error: "rate limit" }), { status: 429 });
      }
      return new Response(JSON.stringify({
        model: "m",
        choices: [{ message: { content: "Fallback succeeded." } }],
      }), { status: 200 });
    },
  });

  assert.deepEqual(seenAuth, ["Bearer key-1", "Bearer key-2"]);
  assert.equal(result.content, "Fallback succeeded.");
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

test("resolveRepositoryReferences verifies commit hashes and rejects fabricated or ambiguous ones", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "gitxplain-refs-"));
  const dbPath = path.join(root, "gitxplain.sqlite");
  try {
    const database = createDatabase(dbPath);
    const repoId = "b".repeat(32);
    const commitA = "1234567" + "a".repeat(33);
    const commitB = "1234567" + "b".repeat(33);
    const commitC = "abcdef0" + "c".repeat(33);

    database.prepare(`
      INSERT INTO repositories (id, owner, name, url, default_branch, default_branch_hash, repository_bytes, indexed_at)
      VALUES (?, 'octo', 'demo', 'https://github.com/octo/demo', 'main', ?, 1024, '2026-01-01T00:00:00Z')
    `).run(repoId, commitC);
    const insertCommit = database.prepare(`
      INSERT INTO commits (repository_id, hash, author, committed_at, subject, graph_order)
      VALUES (?, ?, 'Tester', 1700000000, ?, ?)
    `);
    insertCommit.run(repoId, commitA, "First ambiguous", 0);
    insertCommit.run(repoId, commitB, "Second ambiguous", 1);
    insertCommit.run(repoId, commitC, "Unique commit", 2);

    const repo = database.prepare("SELECT * FROM repositories WHERE id = ?").get(repoId);
    const refs = resolveRepositoryReferences(
      database,
      repo,
      `Check abcdef0, full ${commitA}, ambiguous 1234567, and fake deadbeef.`,
    );

    assert.equal(refs.commits.abcdef0?.shortHash, "abcdef0");
    assert.equal(refs.commits.abcdef0?.hash, commitC);
    assert.equal(refs.commits.abcdef0?.url, `https://github.com/octo/demo/commit/${commitC}`);

    assert.equal(refs.commits[commitA]?.shortHash, commitA.slice(0, 7));
    assert.equal(refs.commits[commitA]?.url, `https://github.com/octo/demo/commit/${commitA}`);

    assert.equal(refs.commits["1234567"], undefined);
    assert.equal(refs.commits.deadbeef, undefined);

    const badRepoRefs = resolveRepositoryReferences(
      database,
      { ...repo, url: "https://evil.example.com/octo/demo" },
      "Check abcdef0",
    );
    assert.deepEqual(badRepoRefs.commits, {});

    database.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
