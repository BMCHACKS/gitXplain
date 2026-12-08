import { Router } from "express";
import path from "node:path";
import { RepositoryError } from "../git/errors.js";
import { getRepositoryInsights } from "../db/insights.js";
import {
  cloneRepository,
  parseRepositoryUrl,
} from "../git/clone.js";
import { indexRepository } from "../git/index-repository.js";
import { runGit } from "../git/commands.js";
import { listModuleFiles } from "../git/modules.js";
import { callLlm } from "../llm/client.js";
import {
  buildChatContext,
  buildSystemPrompt,
  trimConversationHistory,
} from "../llm/context.js";
import { resolveRepositoryReferences } from "../llm/references.js";

const jobs = new Map();
const MAX_ACTIVE_CLONES = 2;
let activeClones = 0;

function emit(job, eventName, data) {
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  job.events.push(frame);
  for (const response of job.clients) response.write(frame);
  if (eventName === "complete" || eventName === "error") {
    job.status = eventName;
    for (const response of job.clients) response.end();
    job.clients.clear();
  }
}

function validateId(id) {
  if (!/^[a-f0-9]{32}$/.test(id)) {
    throw new RepositoryError("INVALID_REPOSITORY_ID", "Invalid repository ID.", 400);
  }
}

function findRepository(database, id) {
  validateId(id);
  const repository = database.prepare(
    "SELECT * FROM repositories WHERE id = ?",
  ).get(id);
  if (!repository) {
    throw new RepositoryError("REPOSITORY_NOT_FOUND", "Repository analysis is not available. Submit the repository again.", 404);
  }
  return repository;
}

function parseInteger(value, fallback, maximum) {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) {
    throw new RepositoryError("INVALID_QUERY", "Graph pagination values must be whole numbers.", 400);
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number > maximum) {
    throw new RepositoryError("INVALID_QUERY", "Graph pagination values are outside the supported range.", 400);
  }
  return number;
}

export function createRepositoryRouter(repositoriesDirectory, database) {
  const router = Router();

  router.post("/", async (request, response, next) => {
    let repository;
    try {
      repository = parseRepositoryUrl(request.body?.url);
    } catch (error) {
      next(error);
      return;
    }

    const currentJob = jobs.get(repository.id);
    if (currentJob?.status === "running") {
      response.status(202).json({ id: repository.id });
      return;
    }
    if (currentJob) jobs.delete(repository.id);
    if (activeClones >= MAX_ACTIVE_CLONES) {
      response.status(429).json({ error: "Two repositories are already being loaded. Try again shortly." });
      return;
    }

    const job = { status: "running", events: [], clients: new Set() };
    jobs.set(repository.id, job);
    activeClones += 1;
    response.status(202).json({ id: repository.id });

    const storedRepository = database.prepare(
      "SELECT * FROM repositories WHERE id = ?",
    ).get(repository.id);
    const cachedRepository = storedRepository
      ? {
          ...storedRepository,
          branches: database.prepare(
            "SELECT name, head_hash FROM branches WHERE repository_id = ?",
          ).all(repository.id),
        }
      : null;

    cloneRepository(repository, repositoriesDirectory, (progress) => {
      if (progress.phase === "complete" && !progress.cacheHit) {
        emit(job, "progress", {
          phase: "analyzing",
          message: "Building commit and dependency graphs.",
          percent: 92,
        });
      } else if (progress.phase !== "complete") {
        emit(job, "progress", progress);
      }
    }, cachedRepository)
      .then(async (summary) => {
        const authorsNeedIndexing = summary.cacheHit && database.prepare(`
          SELECT 1 FROM commits
          WHERE repository_id = ? AND author_email = ''
          LIMIT 1
        `).get(repository.id);
        const analysis = summary.cacheHit && !authorsNeedIndexing
          ? { indexedAt: summary.lastSyncedAt }
          : await indexRepository(database, repository, repositoriesDirectory, summary);
        if (job.status !== "complete") {
          emit(job, "complete", {
            phase: "complete",
            message: "Repository is ready.",
            repository: { id: repository.id, owner: repository.owner, name: repository.name, url: repository.url },
            ...summary,
            ...analysis,
          });
        }
      })
      .catch((error) => {
        const message = error instanceof RepositoryError
          ? error.publicMessage
          : "Repository could not be loaded. Check Git and try again.";
        console.error(`Repository load failed (${repository.id}):`, error.message);
        emit(job, "error", { message, code: error.code || "LOAD_FAILED" });
      })
      .finally(() => {
        activeClones -= 1;
      });
  });

  router.get("/:id/progress", (request, response) => {
    const { id } = request.params;
    if (!/^[a-f0-9]{32}$/.test(id)) {
      response.status(400).json({ error: "Invalid repository ID." });
      return;
    }
    const job = jobs.get(id);
    if (!job) {
      response.status(404).json({ error: "Repository load not found. Submit the repository again." });
      return;
    }

    response.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    response.flushHeaders();
    response.write("retry: 1500\n\n");

    for (const frame of job.events) response.write(frame);
    if (job.status === "complete" || job.status === "error") {
      response.end();
      return;
    }

    job.clients.add(response);
    const heartbeat = setInterval(() => response.write(": keep-alive\n\n"), 15_000);
    response.on("close", () => {
      clearInterval(heartbeat);
      job.clients.delete(response);
    });
  });

  router.get("/:id", (request, response, next) => {
    try {
      const repository = findRepository(database, request.params.id);
      const branches = database.prepare(
        "SELECT name, commit_count AS commitCount, head_hash AS headHash FROM branches WHERE repository_id = ? ORDER BY name",
      ).all(repository.id);
      response.json({ ...repository, branches });
    } catch (error) {
      next(error);
    }
  });

  router.get("/:id/insights", (request, response, next) => {
    try {
      const repository = findRepository(database, request.params.id);
      response.json(getRepositoryInsights(database, repository));
    } catch (error) {
      next(error);
    }
  });

  router.get("/:id/graph", (request, response, next) => {
    try {
      const repository = findRepository(database, request.params.id);
      const limit = parseInteger(request.query.limit, 250, 1000);
      const offset = parseInteger(request.query.offset, 0, Number.MAX_SAFE_INTEGER);
      if (request.query.q !== undefined && typeof request.query.q !== "string") {
        throw new RepositoryError("INVALID_QUERY", "Commit search must be a single text value.", 400);
      }
      const query = typeof request.query.q === "string" ? request.query.q.trim() : "";
      if (query.length > 200) {
        throw new RepositoryError("INVALID_QUERY", "Commit search is limited to 200 characters.", 400);
      }
      const branches = database.prepare(
        "SELECT name, commit_count AS commitCount, head_hash AS headHash FROM branches WHERE repository_id = ? ORDER BY name",
      ).all(repository.id);
      const branchName = request.query.branch;
      if (branchName !== undefined && typeof branchName !== "string") {
        throw new RepositoryError("INVALID_BRANCH", "Choose one branch at a time.", 400);
      }
      if (branchName !== undefined && !branches.some((branch) => branch.name === branchName)) {
        throw new RepositoryError("INVALID_BRANCH", "The requested branch does not exist in this repository.", 400);
      }

      const conditions = ["c.repository_id = ?"];
      const parameters = [repository.id];
      if (branchName !== undefined) {
        conditions.push(`
          EXISTS (
            SELECT 1 FROM commit_branches cb
            WHERE cb.repository_id = c.repository_id
              AND cb.commit_hash = c.hash
              AND cb.branch_name = ?
          )
        `);
        parameters.push(branchName);
      }
      if (query) {
        conditions.push("(instr(lower(c.hash), lower(?)) > 0 OR instr(lower(c.subject), lower(?)) > 0 OR instr(lower(c.author), lower(?)) > 0)");
        parameters.push(query, query, query);
      }
      const where = conditions.join(" AND ");
      const total = database.prepare(
        `SELECT COUNT(*) AS count FROM commits c WHERE ${where}`,
      ).get(...parameters).count;
      const commits = database.prepare(`
        SELECT c.hash, c.author, c.author_email AS authorEmail,
               c.committed_at AS committedAt, c.subject
        FROM commits c
        WHERE ${where}
        ORDER BY c.graph_order, c.hash
        LIMIT ? OFFSET ?
      `).all(...parameters, limit, offset);
      if (commits.length) {
        const hashes = commits.map((commit) => commit.hash);
        const placeholders = hashes.map(() => "?").join(",");
        const parents = database.prepare(`
          SELECT commit_hash AS commitHash, parent_hash AS parentHash
          FROM commit_parents
          WHERE repository_id = ? AND commit_hash IN (${placeholders})
          ORDER BY commit_hash, position
        `).all(repository.id, ...hashes);
        const memberships = database.prepare(`
          SELECT commit_hash AS commitHash, branch_name AS branchName
          FROM commit_branches
          WHERE repository_id = ? AND commit_hash IN (${placeholders})
          ORDER BY branch_name
        `).all(repository.id, ...hashes);
        const parentsByCommit = new Map();
        const branchesByCommit = new Map();
        for (const row of parents) {
          if (!parentsByCommit.has(row.commitHash)) parentsByCommit.set(row.commitHash, []);
          parentsByCommit.get(row.commitHash).push(row.parentHash);
        }
        for (const row of memberships) {
          if (!branchesByCommit.has(row.commitHash)) branchesByCommit.set(row.commitHash, []);
          branchesByCommit.get(row.commitHash).push(row.branchName);
        }
        for (const commit of commits) {
          commit.parents = parentsByCommit.get(commit.hash) || [];
          commit.branches = branchesByCommit.get(commit.hash) || [];
        }
      }
      response.json({
        defaultBranch: repository.default_branch,
        branches,
        commits,
        total,
        limit,
        offset,
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/:id/commits/:hash", async (request, response, next) => {
    try {
      const repository = findRepository(database, request.params.id);
      const { hash } = request.params;
      if (!/^[a-f0-9]{40,64}$/i.test(hash)) {
        throw new RepositoryError("INVALID_COMMIT", "Invalid commit hash.", 400);
      }
      const commit = database.prepare(`
        SELECT hash, author, author_email AS authorEmail,
               committed_at AS committedAt, subject
        FROM commits WHERE repository_id = ? AND hash = ?
      `).get(repository.id, hash);
      if (!commit) {
        throw new RepositoryError("COMMIT_NOT_FOUND", "Commit was not found in this repository.", 404);
      }
      const repositoryPath = path.join(repositoriesDirectory, repository.id);
      const configPath = path.resolve(repositoriesDirectory, "..", ".gitxplain-empty-config");
      const { stdout } = await runGit([
        `--git-dir=${repositoryPath}`,
        "show",
        "-s",
        "--format=%B",
        hash,
      ], { configPath });
      commit.message = stdout.trimEnd();
      commit.parents = database.prepare(`
        SELECT parent_hash AS hash FROM commit_parents
        WHERE repository_id = ? AND commit_hash = ?
        ORDER BY position
      `).all(repository.id, hash).map((parent) => parent.hash);
      commit.branches = database.prepare(`
        SELECT branch_name AS name FROM commit_branches
        WHERE repository_id = ? AND commit_hash = ?
        ORDER BY branch_name
      `).all(repository.id, hash).map((branch) => branch.name);
      response.json(commit);
    } catch (error) {
      next(error);
    }
  });

  router.get("/:id/modules", (request, response, next) => {
    try {
      const repository = findRepository(database, request.params.id);
      const modules = database.prepare(`
        SELECT id, label, file_count AS fileCount, languages
        FROM modules
        WHERE repository_id = ? AND default_branch_hash = ?
        ORDER BY label
      `).all(repository.id, repository.default_branch_hash).map((module) => ({
        ...module,
        languages: JSON.parse(module.languages),
      }));
      const edges = database.prepare(`
        SELECT source_id AS source, target_id AS target, via_files AS viaFiles
        FROM dependencies
        WHERE repository_id = ? AND default_branch_hash = ?
        ORDER BY source_id, target_id
      `).all(repository.id, repository.default_branch_hash).map((edge) => {
        const viaFiles = JSON.parse(edge.viaFiles);
        return { source: edge.source, target: edge.target, viaFileCount: viaFiles.length };
      });
      response.json({ modules, edges });
    } catch (error) {
      next(error);
    }
  });

  router.get("/:id/modules/:moduleId", async (request, response, next) => {
    try {
      const repository = findRepository(database, request.params.id);
      const module = database.prepare(`
        SELECT id, label, file_count AS fileCount, languages
        FROM modules
        WHERE repository_id = ? AND default_branch_hash = ? AND id = ?
      `).get(repository.id, repository.default_branch_hash, request.params.moduleId);
      if (!module) {
        throw new RepositoryError("MODULE_NOT_FOUND", "Module was not found in this repository.", 404);
      }
      module.languages = JSON.parse(module.languages);
      const dependencies = database.prepare(`
        SELECT source_id AS source, target_id AS target, via_files AS viaFiles
        FROM dependencies
        WHERE repository_id = ? AND default_branch_hash = ?
          AND (source_id = ? OR target_id = ?)
        ORDER BY source_id, target_id
      `).all(repository.id, repository.default_branch_hash, module.id, module.id).map((edge) => ({
        source: edge.source,
        target: edge.target,
        viaFiles: JSON.parse(edge.viaFiles),
      }));
      const files = await listModuleFiles(
        path.join(repositoriesDirectory, repository.id),
        repository.default_branch_hash,
        module.id,
        path.resolve(repositoriesDirectory, "..", ".gitxplain-empty-config"),
      );
      response.json({ ...module, dependencies, files });
    } catch (error) {
      next(error);
    }
  });

  router.post("/:id/chat", async (request, response, next) => {
    try {
      const repository = findRepository(database, request.params.id);
      const rawMessage = request.body?.message;
      if (typeof rawMessage !== "string" || !rawMessage.trim()) {
        throw new RepositoryError("INVALID_CHAT_REQUEST", "Enter a question before sending.", 400);
      }
      const message = rawMessage.trim();
      if (message.length > 2000) {
        throw new RepositoryError("INVALID_CHAT_REQUEST", "Chat messages are limited to 2000 characters.", 400);
      }

      const selection = request.body?.selection && typeof request.body.selection === "object"
        ? request.body.selection
        : {};
      const contextText = await buildChatContext({
        database,
        repository,
        repositoriesDirectory,
        question: message,
        selection,
      });
      const history = trimConversationHistory(request.body?.history);
      const messages = [
        { role: "system", content: buildSystemPrompt(contextText) },
        ...history,
        { role: "user", content: message },
      ];
      const result = await callLlm({ messages });
      const references = resolveRepositoryReferences(database, repository, result.content);
      response.json({
        reply: result.content,
        model: result.model,
        references,
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
