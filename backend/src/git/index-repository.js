import path from "node:path";
import { runGit } from "./commands.js";
import { analyzeModules } from "./modules.js";

const COMMIT_LOG_FORMAT = "%H%x00%P%x00%an%x00%ae%x00%ct%x00%s";

async function collectHistory(repositoryPath, summary, configPath) {
  const commits = new Map();
  const branchMemberships = [];
  const branchHeads = new Map();
  const branches = [
    ...summary.branches.filter((branch) => branch.name === summary.defaultBranch),
    ...summary.branches.filter((branch) => branch.name !== summary.defaultBranch),
  ];

  for (const branch of branches) {
    const { stdout } = await runGit([
      `--git-dir=${repositoryPath}`,
      "log",
      "--topo-order",
      `--format=${COMMIT_LOG_FORMAT}`,
      `refs/heads/${branch.name}`,
    ], { configPath });

    for (const record of stdout.split(/\r?\n/).filter(Boolean)) {
      const [hash, parentList, author, authorEmail, timestamp, subject] = record.split("\0");
      if (
        !/^[a-f0-9]{40,64}$/i.test(hash || "")
        || !/^\d+$/.test(timestamp || "")
        || subject === undefined
      ) {
        throw new Error(`Git returned malformed commit data for branch "${branch.name}".`);
      }
      const parents = parentList ? parentList.split(" ").filter(Boolean) : [];
      if (!branchHeads.has(branch.name)) branchHeads.set(branch.name, hash);
      if (!commits.has(hash)) {
        commits.set(hash, {
          hash,
          parents,
          author,
          authorEmail,
          committedAt: Number(timestamp),
          subject,
        });
      }
      branchMemberships.push([hash, branch.name]);
    }
  }
  const childrenByCommit = new Map([...commits.keys()].map((hash) => [hash, 0]));
  for (const commit of commits.values()) {
    for (const parent of commit.parents) {
      if (childrenByCommit.has(parent)) {
        childrenByCommit.set(parent, childrenByCommit.get(parent) + 1);
      }
    }
  }
  const ready = [...commits.values()]
    .filter((commit) => childrenByCommit.get(commit.hash) === 0)
    .sort((left, right) => right.committedAt - left.committedAt || left.hash.localeCompare(right.hash));
  const orderedCommits = [];
  while (ready.length) {
    const commit = ready.shift();
    commit.graphOrder = orderedCommits.length;
    orderedCommits.push(commit);
    for (const parent of commit.parents) {
      if (!childrenByCommit.has(parent)) continue;
      const remainingChildren = childrenByCommit.get(parent) - 1;
      childrenByCommit.set(parent, remainingChildren);
      if (remainingChildren === 0) {
        ready.push(commits.get(parent));
        ready.sort((left, right) => right.committedAt - left.committedAt || left.hash.localeCompare(right.hash));
      }
    }
  }
  if (orderedCommits.length !== commits.size) {
    throw new Error("Git returned commit data that is not an acyclic history.");
  }
  return { commits: orderedCommits, branchMemberships, branchHeads };
}

export async function indexRepository(database, repository, repositoriesDirectory, summary) {
  const repositoryPath = path.join(repositoriesDirectory, repository.id);
  const configPath = path.resolve(repositoriesDirectory, "..", ".gitxplain-empty-config");
  const [{ commits, branchMemberships, branchHeads }, moduleData] = await Promise.all([
    collectHistory(repositoryPath, summary, configPath),
    analyzeModules(repositoryPath, summary.defaultBranch, configPath),
  ]);
  const defaultBranchHash = branchHeads.get(summary.defaultBranch);
  if (!defaultBranchHash) {
    throw new Error(`Git returned no commits for default branch "${summary.defaultBranch}".`);
  }
  const indexedAt = summary.lastSyncedAt || new Date().toISOString();
  const insertRepository = database.prepare(`
    INSERT INTO repositories
      (id, owner, name, url, default_branch, default_branch_hash, repository_bytes, indexed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertBranch = database.prepare(
    "INSERT INTO branches (repository_id, name, commit_count, head_hash) VALUES (?, ?, ?, ?)",
  );
  const insertCommit = database.prepare(`
    INSERT INTO commits
      (repository_id, hash, author, author_email, committed_at, subject, graph_order)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const insertParent = database.prepare(`
    INSERT INTO commit_parents (repository_id, commit_hash, parent_hash, position)
    VALUES (?, ?, ?, ?)
  `);
  const insertMembership = database.prepare(
    "INSERT OR IGNORE INTO commit_branches (repository_id, commit_hash, branch_name) VALUES (?, ?, ?)",
  );
  const insertModule = database.prepare(`
    INSERT INTO modules
      (repository_id, default_branch_hash, id, label, file_count, languages)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const insertDependency = database.prepare(`
    INSERT INTO dependencies
      (repository_id, default_branch_hash, source_id, target_id, via_files)
    VALUES (?, ?, ?, ?, ?)
  `);

  database.transaction(() => {
    database.prepare("DELETE FROM repositories WHERE id = ?").run(repository.id);
    insertRepository.run(
      repository.id,
      repository.owner,
      repository.name,
      repository.url,
      summary.defaultBranch,
      defaultBranchHash,
      summary.repositoryBytes,
      indexedAt,
    );
    for (const branch of summary.branches) {
      const headHash = branchHeads.get(branch.name);
      if (!headHash) throw new Error(`Git returned no commits for branch "${branch.name}".`);
      insertBranch.run(repository.id, branch.name, branch.commitCount, headHash);
    }
    for (const commit of commits) {
      insertCommit.run(
        repository.id,
        commit.hash,
        commit.author || "",
        commit.authorEmail || "",
        commit.committedAt,
        commit.subject || "",
        commit.graphOrder,
      );
      commit.parents.forEach((parent, position) => {
        insertParent.run(repository.id, commit.hash, parent, position);
      });
    }
    for (const [hash, branchName] of branchMemberships) {
      insertMembership.run(repository.id, hash, branchName);
    }
    for (const module of moduleData.modules) {
      insertModule.run(
        repository.id,
        defaultBranchHash,
        module.id,
        module.label,
        module.fileCount,
        JSON.stringify(module.languages),
      );
    }
    for (const edge of moduleData.edges) {
      insertDependency.run(
        repository.id,
        defaultBranchHash,
        edge.source,
        edge.target,
        JSON.stringify(edge.viaFiles),
      );
    }
  })();

  return {
    commitCount: commits.length,
    moduleCount: moduleData.modules.length,
    dependencyCount: moduleData.edges.length,
    indexedAt,
  };
}
