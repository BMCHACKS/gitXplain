import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import express from "express";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDatabase } from "../src/db/database.js";
import { getRepositoryInsights } from "../src/db/insights.js";
import { createRepositoryRouter } from "../src/routes/repos.js";
import { cloneRepository } from "../src/git/clone.js";
import { indexRepository } from "../src/git/index-repository.js";
import { analyzeModules } from "../src/git/modules.js";

function git(directory, args) {
  return execFileSync("git", args, {
    cwd: directory,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function writeSource(directory, filename, content) {
  const file = path.join(directory, filename);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

test("indexes Git parents and default-branch module import evidence", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "gitxplain-index-"));
  const source = path.join(directory, "source");
  const repositoriesDirectory = path.join(directory, "data", "repos");
  const repositoryId = "a".repeat(32);
  const repositoryPath = path.join(repositoriesDirectory, repositoryId);
  const database = createDatabase(path.join(directory, "data", "test.sqlite"));
  try {
    await mkdir(source, { recursive: true });
    await mkdir(repositoriesDirectory, { recursive: true });
    await writeFile(path.join(directory, "data", ".gitxplain-empty-config"), "");
    git(source, ["init", "-b", "main"]);
    git(source, ["config", "user.name", "GitXplain Test"]);
    git(source, ["config", "user.email", "test@example.com"]);

    await writeSource(source, "src/api/index.js", "import { run } from '../core/engine.js';\n");
    await writeSource(source, "src/api/helper.test.js", "import run from '../core/utils.py';\n");
    await writeSource(source, "src/api/task.py", "from core.utils import run\n");
    await writeSource(source, "src/api/Api.java", "package app.api;\nimport app.core.Engine;\n");
    await writeSource(source, "src/core/engine.js", "export function run() { return true; }\n");
    await writeSource(source, "src/core/utils.py", "def run():\n    return True\n");
    await writeSource(source, "src/core/Engine.java", "package app.core;\n");
    git(source, ["add", "."]);
    git(source, ["commit", "-m", "initial source"]);
    git(source, ["branch", "feature"]);

    git(source, ["checkout", "feature"]);
    await writeSource(source, "src/api/feature.ts", "export const feature = true;\n");
    git(source, ["add", "."]);
    git(source, ["commit", "-m", "feature work"]);
    git(source, ["checkout", "main"]);
    await writeSource(source, "src/core/main.js", "export const main = true;\n");
    git(source, ["add", "."]);
    git(source, ["commit", "-m", "main work"]);
    git(source, ["merge", "--no-ff", "feature", "-m", "merge feature"]);
    execFileSync("git", ["clone", "--bare", source, repositoryPath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const branchNames = git(repositoryPath, [
      "--git-dir", repositoryPath,
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads",
    ]).split(/\r?\n/).filter(Boolean);
    const branches = branchNames.map((name) => ({
      name,
      commitCount: Number(git(repositoryPath, [
        "--git-dir", repositoryPath,
        "rev-list",
        "--count",
        `refs/heads/${name}`,
      ])),
    }));
    const summary = {
      defaultBranch: "main",
      branches,
      repositoryBytes: 1024,
    };
    const repository = {
      id: repositoryId,
      owner: "owner",
      name: "repo",
      url: "https://github.com/owner/repo",
    };
    const analysis = await indexRepository(
      database,
      repository,
      repositoriesDirectory,
      summary,
    );

    assert.equal(analysis.commitCount, 4);
    assert.equal(analysis.moduleCount, 2);
    assert.ok(analysis.dependencyCount >= 1);
    assert.equal(database.prepare(`
      SELECT author_email FROM commits
      WHERE repository_id = ? AND subject = 'initial source'
    `).get(repositoryId).author_email, "test@example.com");
    const merge = database.prepare(`
      SELECT hash FROM commits WHERE repository_id = ? AND subject = 'merge feature'
    `).get(repositoryId);
    assert.equal(database.prepare(`
      SELECT COUNT(*) AS count FROM commit_parents
      WHERE repository_id = ? AND commit_hash = ?
    `).get(repositoryId, merge.hash).count, 2);
    assert.equal(database.prepare(`
      SELECT head_hash FROM branches WHERE repository_id = ? AND name = 'main'
    `).get(repositoryId).head_hash, merge.hash);
    assert.equal(database.prepare(`
      SELECT default_branch_hash FROM repositories WHERE id = ?
    `).get(repositoryId).default_branch_hash, merge.hash);
    assert.equal(database.prepare(`
      SELECT COUNT(*) AS count
      FROM commit_parents parent
      JOIN commits child
        ON child.repository_id = parent.repository_id
        AND child.hash = parent.commit_hash
      JOIN commits ancestor
        ON ancestor.repository_id = parent.repository_id
        AND ancestor.hash = parent.parent_hash
      WHERE parent.repository_id = ? AND child.graph_order >= ancestor.graph_order
    `).get(repositoryId).count, 0);
    assert.equal(database.prepare(`
      SELECT file_count FROM modules WHERE repository_id = ? AND id = 'api'
    `).get(repositoryId).file_count, 4);

    const dependency = database.prepare(`
      SELECT via_files AS viaFiles FROM dependencies
      WHERE repository_id = ? AND source_id = 'api' AND target_id = 'core'
    `).get(repositoryId);
    assert.ok(dependency);
    const evidence = JSON.parse(dependency.viaFiles);
    assert.ok(evidence.includes("src/api/index.js"));
    assert.ok(evidence.includes("src/api/task.py"));
    assert.ok(evidence.includes("src/api/Api.java"));
    assert.equal(database.prepare(`
      SELECT default_branch_hash FROM modules WHERE repository_id = ? AND id = 'api'
    `).get(repositoryId).default_branch_hash, merge.hash);
    assert.equal(database.prepare(`
      SELECT default_branch_hash FROM dependencies
      WHERE repository_id = ? AND source_id = 'api' AND target_id = 'core'
    `).get(repositoryId).default_branch_hash, merge.hash);
    const repositoryRecord = database.prepare(
      "SELECT * FROM repositories WHERE id = ?",
    ).get(repositoryId);
    const insights = getRepositoryInsights(database, repositoryRecord);
    assert.equal(insights.summary.totalCommits, 4);
    assert.equal(insights.summary.contributorCount, 1);
    assert.equal(insights.summary.branchCount, 2);
    assert.equal(insights.summary.moduleCount, 2);
    assert.ok(insights.summary.dependencyCount >= 1);
    assert.equal(
      insights.dailyActivity.reduce((total, day) => total + day.commitCount, 0),
      4,
    );
    assert.equal(new Date(`${insights.activityWindowStart}T00:00:00Z`).getUTCDay(), 0);
    assert.ok(insights.dailyActivity.every(({ day }) =>
      day >= insights.activityWindowStart && day <= insights.activityWindowEnd,
    ));
    const app = express();
    app.use("/api/repos", createRepositoryRouter(repositoriesDirectory, database));
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise((resolve) => server.once("listening", resolve));
      const { port } = server.address();
      const graphQuery = new URLSearchParams({ limit: "1" });
      const graphResponse = await fetch(
        `http://127.0.0.1:${port}/api/repos/${repositoryId}/graph?${graphQuery}`,
      );
      const graphResult = await graphResponse.json();
      assert.equal(graphResponse.status, 200);
      assert.equal(graphResult.total, 4);
      assert.equal(graphResult.commits[0].authorEmail, "test@example.com");
      const moduleResponse = await fetch(
        `http://127.0.0.1:${port}/api/repos/${repositoryId}/modules/api`,
      );
      const moduleResult = await moduleResponse.json();
      assert.equal(moduleResponse.status, 200);
      assert.deepEqual(moduleResult.files, [
        "src/api/Api.java",
        "src/api/feature.ts",
        "src/api/index.js",
        "src/api/task.py",
      ]);
    } finally {
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("indexes workspace package imports and manifest dependencies from a bare clone", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "gitxplain-workspaces-"));
  const source = path.join(directory, "source");
  const repositoryPath = path.join(directory, "repo.git");
  const configPath = path.join(directory, "git-config");
  try {
    await mkdir(source, { recursive: true });
    await writeFile(configPath, "");
    git(source, ["init", "-b", "main"]);
    git(source, ["config", "user.name", "GitXplain Test"]);
    git(source, ["config", "user.email", "test@example.com"]);

    await writeSource(source, "packages/app/package.json", JSON.stringify({
      name: "@sample/app",
      dependencies: { "@sample/shared": "*" },
      devDependencies: { "@sample/tools": "*" },
      peerDependencies: { plugin: "*" },
    }));
    await writeSource(source, "packages/app/src/index.ts", [
      'import { shared } from "@sample/shared/feature";',
      'import { engine } from "../../engine/src/engine.js";',
      'import ui from "../../ui/src/index.js";',
      'import folder from "../../folder/src/entry.js";',
      'import page from "../../page/src/home.js";',
      'import plugin from "plugin";',
      'import own from "@sample/app/private";',
      'import React from "react";',
      "",
    ].join("\n"));
    await writeSource(source, "packages/shared/package.json", JSON.stringify({
      name: "@sample/shared",
    }));
    await writeSource(source, "packages/shared/src/feature.ts", "export const shared = true;\n");
    await writeSource(source, "packages/tools/package.json", JSON.stringify({
      name: "@sample/tools",
    }));
    await writeSource(source, "packages/tools/src/index.ts", "export const tool = true;\n");
    await writeSource(source, "packages/plugin/src/index.ts", "export const plugin = true;\n");
    await writeSource(source, "packages/engine/src/engine.ts", "export const engine = true;\n");
    await writeSource(source, "packages/ui/src/index.tsx", "export const ui = true;\n");
    await writeSource(source, "packages/folder/src/entry/index.ts", "export const folder = true;\n");
    await writeSource(source, "packages/page/src/home/index.tsx", "export const page = true;\n");
    git(source, ["add", "."]);
    git(source, ["commit", "-m", "add workspace packages"]);
    execFileSync("git", ["clone", "--bare", source, repositoryPath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const result = await analyzeModules(repositoryPath, "main", configPath);
    assert.equal(result.modules.length, 8);
    assert.deepEqual(result.edges
      .map(({ source: from, target }) => [from, target])
      .sort(([leftSource, leftTarget], [rightSource, rightTarget]) =>
        `${leftSource}:${leftTarget}`.localeCompare(`${rightSource}:${rightTarget}`)), [
      ["app", "engine"],
      ["app", "folder"],
      ["app", "page"],
      ["app", "plugin"],
      ["app", "shared"],
      ["app", "tools"],
      ["app", "ui"],
    ]);

    const appToShared = result.edges.find(({ source, target }) =>
      source === "app" && target === "shared",
    );
    assert.deepEqual(appToShared.viaFiles, [
      "packages/app/package.json",
      "packages/app/src/index.ts",
    ]);
    assert.ok(result.edges.find(({ source, target }) => source === "app" && target === "plugin")
      .viaFiles.includes("packages/app/package.json"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("clones and indexes every commit beyond the former 100-commit cap", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "gitxplain-long-history-"));
  const repositoriesDirectory = path.join(directory, "data", "repos");
  const repositoryId = "b".repeat(32);
  const repositoryPath = path.join(repositoriesDirectory, repositoryId);
  const database = createDatabase(path.join(directory, "data", "test.sqlite"));
  const repository = {
    id: repositoryId,
    owner: "owner",
    name: "long-history",
    url: "https://github.com/owner/long-history",
    cloneUrl: "https://github.com/owner/long-history.git",
  };
  try {
    await mkdir(repositoriesDirectory, { recursive: true });
    await writeFile(path.join(directory, "data", ".gitxplain-empty-config"), "");
    execFileSync("git", ["init", "--bare", repositoryPath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stream = "feature done\nreset refs/heads/main\n";
    for (let index = 1; index <= 105; index += 1) {
      const message = `commit ${index}\n`;
      stream +=
        `commit refs/heads/main\nmark :${index}\n` +
        "author Test <test@example.com> 1700000000 +0000\n" +
        "committer Test <test@example.com> 1700000000 +0000\n" +
        `data ${Buffer.byteLength(message)}\n${message}\n`;
      if (index > 1) stream += `from :${index - 1}\n`;
      stream += "\n";
    }
    stream += "done\n";
    execFileSync("git", [`--git-dir=${repositoryPath}`, "fast-import"], {
      input: stream,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    execFileSync("git", [
      `--git-dir=${repositoryPath}`,
      "symbolic-ref",
      "HEAD",
      "refs/heads/main",
    ], { stdio: "ignore" });

    const summary = await cloneRepository(repository, repositoriesDirectory, () => {});
    assert.equal(summary.branches[0].commitCount, 105);
    const analysis = await indexRepository(
      database,
      repository,
      repositoriesDirectory,
      summary,
    );
    assert.equal(analysis.commitCount, 105);
    assert.equal(database.prepare(`
      SELECT COUNT(*) AS count FROM commits WHERE repository_id = ?
    `).get(repositoryId).count, 105);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
