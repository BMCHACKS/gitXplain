import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export function createDatabase(filename) {
  mkdirSync(path.dirname(filename), { recursive: true });
  const database = new Database(filename);
  database.pragma("foreign_keys = ON");
  database.pragma("journal_mode = WAL");
  database.exec(`
    CREATE TABLE IF NOT EXISTS repositories (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      default_branch TEXT NOT NULL,
      default_branch_hash TEXT NOT NULL DEFAULT '',
      repository_bytes INTEGER NOT NULL,
      indexed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS branches (
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      commit_count INTEGER NOT NULL,
      head_hash TEXT NOT NULL,
      PRIMARY KEY (repository_id, name)
    );
    CREATE TABLE IF NOT EXISTS commits (
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      hash TEXT NOT NULL,
      author TEXT NOT NULL,
      author_email TEXT NOT NULL DEFAULT '',
      committed_at INTEGER NOT NULL,
      subject TEXT NOT NULL,
      graph_order INTEGER NOT NULL,
      PRIMARY KEY (repository_id, hash)
    );
    CREATE TABLE IF NOT EXISTS commit_parents (
      repository_id TEXT NOT NULL,
      commit_hash TEXT NOT NULL,
      parent_hash TEXT NOT NULL,
      position INTEGER NOT NULL,
      PRIMARY KEY (repository_id, commit_hash, position),
      FOREIGN KEY (repository_id, commit_hash)
        REFERENCES commits(repository_id, hash) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS commit_branches (
      repository_id TEXT NOT NULL,
      commit_hash TEXT NOT NULL,
      branch_name TEXT NOT NULL,
      PRIMARY KEY (repository_id, commit_hash, branch_name),
      FOREIGN KEY (repository_id, commit_hash)
        REFERENCES commits(repository_id, hash) ON DELETE CASCADE,
      FOREIGN KEY (repository_id, branch_name)
        REFERENCES branches(repository_id, name) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS commits_time_idx
      ON commits(repository_id, committed_at DESC);
    CREATE INDEX IF NOT EXISTS commits_subject_idx
      ON commits(repository_id, subject);
    CREATE TABLE IF NOT EXISTS modules (
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      default_branch_hash TEXT NOT NULL DEFAULT '',
      id TEXT NOT NULL,
      label TEXT NOT NULL,
      file_count INTEGER NOT NULL,
      languages TEXT NOT NULL,
      PRIMARY KEY (repository_id, id)
    );
    CREATE TABLE IF NOT EXISTS dependencies (
      repository_id TEXT NOT NULL,
      default_branch_hash TEXT NOT NULL DEFAULT '',
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      via_files TEXT NOT NULL,
      PRIMARY KEY (repository_id, source_id, target_id),
      FOREIGN KEY (repository_id, source_id)
        REFERENCES modules(repository_id, id) ON DELETE CASCADE,
      FOREIGN KEY (repository_id, target_id)
        REFERENCES modules(repository_id, id) ON DELETE CASCADE
    );
  `);
  const branchColumns = database.pragma("table_info(branches)");
  if (!branchColumns.some((column) => column.name === "head_hash")) {
    database.exec("ALTER TABLE branches ADD COLUMN head_hash TEXT NOT NULL DEFAULT ''");
  }
  const commitColumns = database.pragma("table_info(commits)");
  if (!commitColumns.some((column) => column.name === "author_email")) {
    database.exec("ALTER TABLE commits ADD COLUMN author_email TEXT NOT NULL DEFAULT ''");
  }
  for (const [table, column] of [
    ["repositories", "default_branch_hash"],
    ["modules", "default_branch_hash"],
    ["dependencies", "default_branch_hash"],
  ]) {
    const columns = database.pragma(`table_info(${table})`);
    if (!columns.some((entry) => entry.name === column)) {
      database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
    }
  }
  const repositoryColumns = database.pragma("table_info(repositories)");
  if (repositoryColumns.some((column) => column.name === "default_branch")) {
    database.exec(`
      UPDATE repositories
      SET default_branch_hash = COALESCE((
        SELECT head_hash FROM branches
        WHERE branches.repository_id = repositories.id
          AND branches.name = repositories.default_branch
      ), '')
      WHERE default_branch_hash = '';
      UPDATE modules
      SET default_branch_hash = COALESCE((
        SELECT repositories.default_branch_hash
        FROM repositories WHERE repositories.id = modules.repository_id
      ), '')
      WHERE default_branch_hash = '';
      UPDATE dependencies
      SET default_branch_hash = COALESCE((
        SELECT repositories.default_branch_hash
        FROM repositories WHERE repositories.id = dependencies.repository_id
      ), '')
      WHERE default_branch_hash = '';
    `);
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS modules_tip_idx
      ON modules(repository_id, default_branch_hash);
    CREATE INDEX IF NOT EXISTS dependencies_tip_idx
      ON dependencies(repository_id, default_branch_hash);
  `);
  return database;
}
