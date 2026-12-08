import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { createDatabase } from "../src/db/database.js";

test("adds branch head hashes and commit author emails to an existing SQLite database", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "gitxplain-db-"));
  const filename = path.join(directory, "gitxplain.sqlite");
  try {
    const previous = new Database(filename);
    previous.exec(`
      CREATE TABLE repositories (id TEXT PRIMARY KEY);
      CREATE TABLE branches (
        repository_id TEXT NOT NULL REFERENCES repositories(id),
        name TEXT NOT NULL,
        commit_count INTEGER NOT NULL,
        PRIMARY KEY (repository_id, name)
      );
      CREATE TABLE commits (
        repository_id TEXT NOT NULL,
        hash TEXT NOT NULL,
        author TEXT NOT NULL,
        committed_at INTEGER NOT NULL,
        subject TEXT NOT NULL,
        graph_order INTEGER NOT NULL,
        PRIMARY KEY (repository_id, hash)
      );
    `);
    previous.close();

    const database = createDatabase(filename);
    const headColumn = database.pragma("table_info(branches)")
      .find((column) => column.name === "head_hash");
    assert.ok(headColumn);
    assert.equal(headColumn.dflt_value, "''");
    const authorEmailColumn = database.pragma("table_info(commits)")
      .find((column) => column.name === "author_email");
    assert.ok(authorEmailColumn);
    assert.equal(authorEmailColumn.dflt_value, "''");
    database.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
