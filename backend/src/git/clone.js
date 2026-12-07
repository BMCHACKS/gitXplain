import { createHash } from "node:crypto";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { directorySize, runGit } from "./commands.js";
import { RepositoryError } from "./errors.js";
import {
  assertBranchCount,
  assertRepositorySize,
} from "./limits.js";

const CLONE_TIMEOUT_MS = 5 * 60 * 1000;

export function parseRepositoryUrl(input) {
  if (typeof input !== "string" || input.length > 2048) {
    throw new RepositoryError("INVALID_URL", "Enter a valid public GitHub repository URL.", 400);
  }

  let url;
  try {
    url = new URL(input);
  } catch {
    throw new RepositoryError("INVALID_URL", "Enter a valid public GitHub repository URL.", 400);
  }

  const segments = url.pathname.split("/").filter(Boolean);
  if (
    url.protocol !== "https:" ||
    url.hostname.toLowerCase() !== "github.com" ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash ||
    segments.length !== 2 ||
    segments.some((segment) => !/^[A-Za-z0-9_.-]+$/.test(segment) || segment === "." || segment === "..")
  ) {
    throw new RepositoryError("INVALID_URL", "Use an HTTPS GitHub URL in the form github.com/owner/repository.", 400);
  }

  const owner = segments[0].toLowerCase();
  const name = segments[1].replace(/\.git$/i, "").toLowerCase();
  if (!name || name === "." || name === "..") {
    throw new RepositoryError("INVALID_URL", "Enter a valid public GitHub repository URL.", 400);
  }

  const urlWithoutGit = `https://github.com/${owner}/${name}`;
  return {
    owner,
    name,
    url: urlWithoutGit,
    cloneUrl: `${urlWithoutGit}.git`,
    id: createHash("sha256").update(urlWithoutGit).digest("hex").slice(0, 32),
  };
}

async function getBranches(repositoryPath, configPath) {
  const { stdout } = await runGit([
    `--git-dir=${repositoryPath}`,
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/heads",
  ], { configPath });
  return stdout.split(/\r?\n/).filter(Boolean);
}

async function summarizeClone(repositoryPath, configPath, defaultBranch) {
  const branches = await getBranches(repositoryPath, configPath);
  if (branches.length === 0) {
    throw new RepositoryError("EMPTY_REPOSITORY", "This repository is empty and has no branches.");
  }
  assertBranchCount(branches);

  const branchDetails = [];
  for (const branch of branches) {
    const [{ stdout: count }, { stdout: headHash }] = await Promise.all([
      runGit([
        `--git-dir=${repositoryPath}`,
        "rev-list",
        "--count",
        `refs/heads/${branch}`,
      ], { configPath }),
      runGit([
        `--git-dir=${repositoryPath}`,
        "rev-parse",
        `refs/heads/${branch}`,
      ], { configPath }),
    ]);
    const commitCount = Number(count.trim());
    branchDetails.push({ name: branch, commitCount, headHash: headHash.trim() });
  }

  return {
    defaultBranch: branches.includes(defaultBranch) ? defaultBranch : branches[0],
    branches: branchDetails,
    repositoryBytes: await directorySize(repositoryPath),
  };
}

async function getRemoteBranches(cloneUrl, configPath) {
  let heads;
  try {
    heads = await runGit(["ls-remote", "--heads", cloneUrl], {
      configPath,
      timeoutMs: 30_000,
    });
  } catch (error) {
    if (error?.code === "GIT_UNAVAILABLE" || error?.code === "GIT_TIMEOUT") throw error;
    throw new RepositoryError("REPOSITORY_UNAVAILABLE", "Repository not found or private, or GitHub is unreachable.");
  }

  const branches = new Map();
  for (const line of heads.stdout.split(/\r?\n/).filter(Boolean)) {
    const match = line.match(/^([0-9a-f]{40,64})\s+refs\/heads\/(.+)$/i);
    if (match) branches.set(match[2], match[1]);
  }
  if (branches.size === 0) {
    throw new RepositoryError("EMPTY_REPOSITORY", "This repository is empty and has no branches.");
  }
  assertBranchCount([...branches.keys()]);
  return branches;
}

async function getRemoteDefaultBranch(cloneUrl, configPath, branches, fallbackBranch) {
  const { stdout } = await runGit(["ls-remote", "--symref", cloneUrl, "HEAD"], {
    configPath,
    timeoutMs: 30_000,
  });
  const defaultBranch = stdout.match(/^ref:\s+refs\/heads\/(.+)\s+HEAD$/m)?.[1];
  if (branches.has(defaultBranch)) return defaultBranch;
  if (branches.has(fallbackBranch)) return fallbackBranch;
  return branches.keys().next().value;
}

export function branchTipsMatch(remoteBranches, cachedBranches) {
  if (remoteBranches.size !== cachedBranches.length) return false;
  const cachedTips = new Map(cachedBranches.map((branch) => [branch.name, branch.head_hash]));
  return [...remoteBranches].every(([name, hash]) => cachedTips.get(name) === hash);
}

function repositoryDetails(repository) {
  return {
    id: repository.id,
    owner: repository.owner,
    name: repository.name,
    url: repository.url,
  };
}

export async function cloneRepository(repository, repositoriesDirectory, onProgress, cachedRepository = null) {
  const { id, cloneUrl } = repository;
  await mkdir(repositoriesDirectory, { recursive: true });
  const configPath = path.resolve(repositoriesDirectory, "..", ".gitxplain-empty-config");
  await writeFile(configPath, "", { flag: "a" });

  const repositoryPath = path.join(repositoriesDirectory, id);
  let existing = null;
  try {
    existing = await stat(repositoryPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (existing?.isDirectory()) {
    let defaultBranch;
    let summary;
    try {
      const { stdout } = await runGit([
        `--git-dir=${repositoryPath}`,
        "symbolic-ref",
        "HEAD",
      ], { configPath });
      defaultBranch = stdout.trim().replace(/^refs\/heads\//, "");
      summary = await summarizeClone(repositoryPath, configPath, defaultBranch);
      assertRepositorySize(summary.repositoryBytes);
    } catch (error) {
      if (!(error instanceof RepositoryError) || error.code !== "GIT_FAILED") throw error;
      onProgress({ phase: "checking", message: "Replacing an invalid cached clone.", percent: 3 });
      await rm(repositoryPath, { recursive: true, force: true });
    }
    if (summary) {
      let remoteBranches;
      try {
        remoteBranches = await getRemoteBranches(cloneUrl, configPath);
      } catch {
        summary = {
          ...summary,
          ...(cachedRepository ? { cacheHit: true } : {}),
          lastSyncedAt: cachedRepository?.indexed_at || new Date(existing.mtimeMs).toISOString(),
          syncWarning: "GitHub could not be checked. Showing the cached repository copy.",
        };
        onProgress({
          phase: "complete",
          message: "Showing the cached repository copy.",
          percent: 100,
          repository: repositoryDetails(repository),
          ...summary,
        });
        return summary;
      }

      const localBranches = cachedRepository?.branches || summary.branches.map((branch) => ({
        name: branch.name,
        head_hash: branch.headHash,
      }));
      if (branchTipsMatch(remoteBranches, localBranches)) {
        if (cachedRepository) {
          summary = {
            ...summary,
            cacheHit: true,
            lastSyncedAt: cachedRepository.indexed_at,
          };
        }
      } else {
        onProgress({ phase: "fetching", message: "Updating repository history.", percent: 10 });
        await runGit([
          `--git-dir=${repositoryPath}`,
          "fetch",
          "--prune",
          "origin",
          "+refs/heads/*:refs/heads/*",
        ], {
          configPath,
          timeoutMs: CLONE_TIMEOUT_MS,
          timeoutMessage: "Updating timed out. Check your connection and try again.",
          sizeLimitDirectory: repositoryPath,
        });
        defaultBranch = await getRemoteDefaultBranch(
          cloneUrl,
          configPath,
          remoteBranches,
          cachedRepository?.default_branch || defaultBranch,
        );
        summary = await summarizeClone(repositoryPath, configPath, defaultBranch);
        assertRepositorySize(summary.repositoryBytes);
        summary.updated = true;
      }
      onProgress({
        phase: "complete",
        message: summary.updated ? "Repository history is updated." : "Repository is ready.",
        percent: 100,
        repository: repositoryDetails(repository),
        ...summary,
      });
      return summary;
    }
  }

  onProgress({ phase: "checking", message: "Checking repository access and limits.", percent: 5 });
  const remoteBranches = await getRemoteBranches(cloneUrl, configPath);
  const defaultBranch = await getRemoteDefaultBranch(cloneUrl, configPath, remoteBranches, null);
  onProgress({ phase: "cloning", message: "Cloning repository history.", percent: 15 });
  let lastClonePercent = 15;

  try {
    await runGit([
      "clone",
      "--bare",
      "--no-tags",
      "--progress",
      "--",
      cloneUrl,
      repositoryPath,
    ], {
      configPath,
      timeoutMs: CLONE_TIMEOUT_MS,
      timeoutMessage: "Cloning timed out. Check your connection and try again.",
      sizeLimitDirectory: repositoryPath,
      onStderr: (text) => {
        const progressMatches = [
          ...text.matchAll(/(Receiving objects|Resolving deltas):\s*(\d{1,3})%/g),
        ];
        if (!progressMatches.length) return;

        const latest = progressMatches[progressMatches.length - 1];
        const percentage = Number(latest[2]);
        const proposedPercent = latest[1] === "Receiving objects"
          ? 15 + Math.round(percentage * 0.5)
          : 65 + Math.round(percentage * 0.15);
        lastClonePercent = Math.max(lastClonePercent, Math.min(80, proposedPercent));
        onProgress({
          phase: "cloning",
          message: "Downloading repository history.",
          percent: lastClonePercent,
        });
      },
    });

    onProgress({ phase: "checking", message: "Checking branch and repository limits.", percent: 85 });
    const summary = await summarizeClone(repositoryPath, configPath, defaultBranch);
    assertRepositorySize(summary.repositoryBytes);
    onProgress({
      phase: "complete",
      message: "Repository is ready.",
      percent: 100,
      repository: repositoryDetails(repository),
      ...summary,
    });
    return summary;
  } catch (error) {
    await rm(repositoryPath, { recursive: true, force: true });
    throw error;
  }
}
