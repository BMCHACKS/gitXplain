import path from "node:path";
import { runGit } from "../git/commands.js";

const MAX_CONTEXT_CHARS = 18_000;
const MAX_DIFF_CHARS = 3_500;
const MAX_SNIPPET_CHARS = 1_800;
const MAX_HISTORY_CHARS = 6_000;
const MAX_HISTORY_TURNS = 12;

const STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "what", "how", "why",
  "where", "when", "who", "which", "does", "did", "are", "was", "were", "can",
  "could", "would", "should", "have", "has", "had", "into", "about", "there",
  "their", "they", "them", "then", "than", "also", "just", "only", "more",
  "explain", "show", "tell", "repo", "repository", "code", "file", "files",
  "commit", "commits", "module", "modules", "branch", "branches",
]);

function truncateText(text, maxChars) {
  if (!text || text.length <= maxChars) return text || "";
  return `${text.slice(0, Math.max(0, maxChars - 24)).trimEnd()}\n... [truncated]`;
}

function extractKeywords(question) {
  const tokens = question
    .toLowerCase()
    .replace(/[^a-z0-9_./-]+/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 3 && !STOPWORDS.has(token));
  return [...new Set(tokens)].slice(0, 6);
}

function extractHashCandidates(question) {
  const matches = question.match(/\b[a-f0-9]{6,40}\b/gi) || [];
  return [...new Set(matches.map((hash) => hash.toLowerCase()))].slice(0, 4);
}

function extractCommitRange(question) {
  const match = question.match(/\b([a-f0-9]{6,40})\.\.([a-f0-9]{6,40})\b/i);
  if (!match) return null;
  return { from: match[1].toLowerCase(), to: match[2].toLowerCase() };
}

function resolveCommitByPrefix(database, repositoryId, prefix) {
  if (!/^[a-f0-9]{6,64}$/i.test(prefix)) return null;
  return database.prepare(`
    SELECT hash, author, committed_at AS committedAt, subject
    FROM commits
    WHERE repository_id = ? AND hash LIKE ?
    ORDER BY graph_order
    LIMIT 1
  `).get(repositoryId, `${prefix.toLowerCase()}%`) || null;
}

async function readCommitDiff(repositoryPath, configPath, hash) {
  try {
    const { stdout } = await runGit([
      `--git-dir=${repositoryPath}`,
      "show",
      "--stat",
      "--patch",
      "--unified=3",
      "--date=iso-strict",
      "--no-color",
      hash,
    ], { configPath });
    return truncateText(stdout.trimEnd(), MAX_DIFF_CHARS);
  } catch {
    return null;
  }
}

function getCommitBranches(database, repositoryId, hash) {
  return database.prepare(`
    SELECT branch_name AS name
    FROM commit_branches
    WHERE repository_id = ? AND commit_hash = ?
    ORDER BY branch_name
  `).all(repositoryId, hash).map((row) => row.name);
}

function formatCommitHeader(commit, branches, { selected = false, label = "Commit" } = {}) {
  const date = new Date(commit.committedAt * 1000).toISOString();
  const prefix = selected ? `Selected ${label}` : label;
  return `[${prefix} ${commit.hash} | Date: ${date} | Author: ${commit.author || "unknown"} | Branches: ${branches.length ? branches.join(", ") : "none"} | Subject: ${commit.subject}]`;
}

async function readRangeDiff(repositoryPath, configPath, fromHash, toHash) {
  try {
    const [{ stdout: logOut }, { stdout: diffOut }] = await Promise.all([
      runGit([
        `--git-dir=${repositoryPath}`,
        "log",
        "--oneline",
        "-n",
        "20",
        `${fromHash}..${toHash}`,
      ], { configPath }),
      runGit([
        `--git-dir=${repositoryPath}`,
        "diff",
        "--stat",
        "--patch",
        "--unified=2",
        "--no-color",
        `${fromHash}..${toHash}`,
      ], { configPath }),
    ]);
    const combined = [
      logOut.trim() ? `Commits in range:\n${logOut.trim()}` : "",
      diffOut.trim() ? `Diff:\n${diffOut.trim()}` : "",
    ].filter(Boolean).join("\n\n");
    return truncateText(combined, MAX_DIFF_CHARS * 1.5);
  } catch {
    return null;
  }
}

async function listTrackedFiles(repositoryPath, configPath, ref) {
  try {
    const { stdout } = await runGit([
      `--git-dir=${repositoryPath}`,
      "ls-tree",
      "-r",
      "-z",
      "--name-only",
      ref,
    ], { configPath });
    return stdout.split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

async function readFileSnippet(repositoryPath, configPath, ref, filePath, focusLine = null) {
  try {
    const { stdout } = await runGit([
      `--git-dir=${repositoryPath}`,
      "show",
      `${ref}:${filePath}`,
    ], { configPath });
    const lines = stdout.split(/\r?\n/);
    if (focusLine && Number.isInteger(focusLine) && focusLine > 0) {
      const start = Math.max(0, focusLine - 20);
      const end = Math.min(lines.length, focusLine + 25);
      const numbered = lines
        .slice(start, end)
        .map((line, idx) => `${start + idx + 1}: ${line}`)
        .join("\n");
      return truncateText(numbered, MAX_SNIPPET_CHARS);
    }
    const numbered = lines
      .slice(0, 80)
      .map((line, idx) => `${idx + 1}: ${line}`)
      .join("\n");
    return truncateText(numbered, MAX_SNIPPET_CHARS);
  } catch {
    return null;
  }
}

async function searchCodeSnippets(repositoryPath, configPath, ref, keywords, trackedFiles) {
  if (!keywords.length) return [];
  const results = [];
  const seenFiles = new Set();

  // 1. Prioritize tracked files whose path matches a keyword.
  for (const filePath of trackedFiles) {
    if (results.length >= 3) break;
    const lower = filePath.toLowerCase();
    if (keywords.some((kw) => lower.includes(kw)) && !/\.(png|jpg|jpeg|gif|ico|svg|lock|sqlite)$/i.test(lower)) {
      const snippet = await readFileSnippet(repositoryPath, configPath, ref, filePath);
      if (snippet) {
        seenFiles.add(filePath);
        results.push({ filePath, snippet, reason: "path match" });
      }
    }
  }

  // 2. Run git grep for keywords in source files if we still have room.
  for (const keyword of keywords.slice(0, 3)) {
    if (results.length >= 4) break;
    try {
      const { stdout } = await runGit([
        `--git-dir=${repositoryPath}`,
        "grep",
        "-n",
        "-I",
        "-F",
        "-i",
        "-m",
        "2",
        keyword,
        ref,
      ], { configPath, allowedExitCodes: [1] });
      const prefix = `${ref}:`;
      for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
        if (results.length >= 4) break;
        if (!line.startsWith(prefix)) continue;
        const rest = line.slice(prefix.length);
        const firstColon = rest.indexOf(":");
        if (firstColon === -1) continue;
        const filePath = rest.slice(0, firstColon);
        const afterPath = rest.slice(firstColon + 1);
        const secondColon = afterPath.indexOf(":");
        const lineNumber = secondColon !== -1 ? Number(afterPath.slice(0, secondColon)) : null;
        if (seenFiles.has(filePath) || /package-lock\.json$/i.test(filePath)) continue;
        const snippet = await readFileSnippet(repositoryPath, configPath, ref, filePath, lineNumber);
        if (snippet) {
          seenFiles.add(filePath);
          results.push({ filePath, snippet, reason: `matched "${keyword}"` });
        }
      }
    } catch {
      // Ignore grep failures for unusual patterns.
    }
  }

  return results;
}

export function trimConversationHistory(history) {
  if (!Array.isArray(history)) return [];
  const valid = history
    .filter((entry) =>
      entry
      && (entry.role === "user" || entry.role === "assistant")
      && typeof entry.content === "string"
      && entry.content.trim().length > 0,
    )
    .map((entry) => ({ role: entry.role, content: entry.content.trim() }));

  const selected = [];
  let charCount = 0;
  for (let i = valid.length - 1; i >= 0 && selected.length < MAX_HISTORY_TURNS; i -= 1) {
    const entry = valid[i];
    if (charCount + entry.content.length > MAX_HISTORY_CHARS && selected.length > 0) break;
    selected.unshift({
      role: entry.role,
      content: truncateText(entry.content, MAX_HISTORY_CHARS),
    });
    charCount += entry.content.length;
  }
  return selected;
}

export function buildSystemPrompt(contextText) {
  return [
    "You are GitXplain, a technical assistant that helps developers understand unfamiliar GitHub repositories using retrieved Git and codebase evidence.",
    "",
    "Grounding & Accuracy Rules:",
    "- Base every statement strictly on the retrieved repository context and conversation history.",
    "- Never invent motivations, design intent, runtime side effects, or broader technical implications that are not directly supported by the commit message, diff, dependencies, or source snippets.",
    "- Cite exact short commit hashes (7+ chars) and exact file paths for every claim.",
    "- If the retrieved context does not contain enough information to answer part or all of the question, explicitly state what is missing or cannot be established from the repository data.",
    "",
    "Response Structure (adapt to the question):",
    "- For commit-related or change-focused questions, structure your explanation clearly with:",
    "  1. **Commit info**: message, hash, author, date, and branch(es).",
    "  2. **What changed**: a clear technical summary of the actual modifications.",
    "  3. **Files affected**: each relevant file and what changed in it.",
    "  4. **Impact**: implications of the changes *only* when supported by the diff, callers, or module dependencies in the context (otherwise omit or state that impact cannot be determined from the retrieved data).",
    "  5. **Evidence**: the exact commit hashes and file paths supporting the explanation.",
    "- For architecture, module, or code-flow questions, explain the relevant components, imports, and control/data flow directly with file paths and symbols.",
    "- For brief or follow-up questions, respond concisely without forcing unnecessary sections.",
    "",
    "--- REPOSITORY CONTEXT ---",
    contextText,
    "--- END REPOSITORY CONTEXT ---",
  ].join("\n");
}

export async function buildChatContext({
  database,
  repository,
  repositoriesDirectory,
  question,
  selection = {},
}) {
  const repositoryPath = path.join(repositoriesDirectory, repository.id);
  const configPath = path.resolve(repositoriesDirectory, "..", ".gitxplain-empty-config");
  const defaultRef = `refs/heads/${repository.default_branch}`;

  const branches = database.prepare(
    "SELECT name, commit_count AS commitCount, head_hash AS headHash FROM branches WHERE repository_id = ? ORDER BY name",
  ).all(repository.id);
  const modules = database.prepare(
    "SELECT id, label, file_count AS fileCount, languages FROM modules WHERE repository_id = ? AND default_branch_hash = ? ORDER BY file_count DESC, label",
  ).all(repository.id, repository.default_branch_hash).map((item) => ({
    ...item,
    languages: JSON.parse(item.languages),
  }));

  const sections = [];
  sections.push([
    `Repository: ${repository.owner}/${repository.name} (${repository.url})`,
    `Default branch: ${repository.default_branch} (${repository.default_branch_hash.slice(0, 12)})`,
    `Branches (${branches.length}): ${branches.map((b) => `${b.name} (${b.commitCount} commits, tip ${b.headHash.slice(0, 7)})`).join("; ")}`,
    modules.length
      ? `Modules (${modules.length}): ${modules.slice(0, 25).map((m) => `${m.id} [${m.fileCount} files: ${m.languages.join("/")}]`).join(", ")}`
      : "Modules: none detected on default branch",
  ].join("\n"));

  const inspectedHashes = new Set();
  const commitDiffBlocks = [];

  // 1. Selected commit range (from UI or question).
  const range = selection?.commitRange?.from && selection?.commitRange?.to
    ? selection.commitRange
    : extractCommitRange(question);
  if (range) {
    const fromCommit = resolveCommitByPrefix(database, repository.id, range.from);
    const toCommit = resolveCommitByPrefix(database, repository.id, range.to);
    if (fromCommit && toCommit) {
      const rangeDiff = await readRangeDiff(repositoryPath, configPath, fromCommit.hash, toCommit.hash);
      if (rangeDiff) {
        commitDiffBlocks.push(
          `[Commit Range ${fromCommit.hash.slice(0, 7)}..${toCommit.hash.slice(0, 7)}]\n${rangeDiff}`,
        );
      }
    }
  }

  // 2. Selected commit or hashes mentioned in question.
  const targetHashes = [];
  if (typeof selection?.commitHash === "string" && selection.commitHash.trim()) {
    targetHashes.push(selection.commitHash.trim());
  }
  for (const candidate of extractHashCandidates(question)) {
    targetHashes.push(candidate);
  }

  for (const prefix of targetHashes) {
    if (commitDiffBlocks.length >= 3) break;
    const commit = resolveCommitByPrefix(database, repository.id, prefix);
    if (!commit || inspectedHashes.has(commit.hash)) continue;
    inspectedHashes.add(commit.hash);
    const diff = await readCommitDiff(repositoryPath, configPath, commit.hash);
    if (diff) {
      const isSelected = selection?.commitHash && commit.hash.startsWith(selection.commitHash.toLowerCase());
      const commitBranches = getCommitBranches(database, repository.id, commit.hash);
      commitDiffBlocks.push(
        `${formatCommitHeader(commit, commitBranches, { selected: isSelected })}\n${diff}`,
      );
    }
  }

  // 3. Keyword-matched commits if no explicit commit was inspected yet.
  const keywords = extractKeywords(question);
  if (commitDiffBlocks.length === 0 && keywords.length > 0) {
    const matchedCommits = [];
    for (const kw of keywords.slice(0, 3)) {
      const rows = database.prepare(`
        SELECT hash, author, committed_at AS committedAt, subject
        FROM commits
        WHERE repository_id = ?
          AND (instr(lower(subject), lower(?)) > 0 OR instr(lower(author), lower(?)) > 0)
        ORDER BY graph_order
        LIMIT 2
      `).all(repository.id, kw, kw);
      for (const row of rows) {
        if (!inspectedHashes.has(row.hash)) {
          inspectedHashes.add(row.hash);
          matchedCommits.push(row);
        }
      }
    }
    for (const commit of matchedCommits.slice(0, 2)) {
      const diff = await readCommitDiff(repositoryPath, configPath, commit.hash);
      if (diff) {
        const commitBranches = getCommitBranches(database, repository.id, commit.hash);
        commitDiffBlocks.push(
          `${formatCommitHeader(commit, commitBranches, { label: "Matched Commit" })}\n${diff}`,
        );
      }
    }
  }

  if (commitDiffBlocks.length) {
    sections.push(`Relevant Commit Diffs:\n${commitDiffBlocks.join("\n\n")}`);
  }

  // 4. Selected or question-matched module details & evidence files.
  const lowerQuestion = question.toLowerCase();
  const targetModuleIds = new Set();
  if (typeof selection?.moduleId === "string" && selection.moduleId.trim()) {
    targetModuleIds.add(selection.moduleId.trim());
  }
  for (const mod of modules) {
    if (lowerQuestion.includes(mod.id.toLowerCase()) || lowerQuestion.includes(mod.label.toLowerCase())) {
      targetModuleIds.add(mod.id);
    }
  }

  const trackedFiles = await listTrackedFiles(repositoryPath, configPath, defaultRef);
  const snippetBlocks = [];
  const snippetFiles = new Set();

  for (const modId of [...targetModuleIds].slice(0, 2)) {
    const mod = modules.find((item) => item.id === modId);
    if (!mod) continue;
    const deps = database.prepare(`
      SELECT source_id AS source, target_id AS target, via_files AS viaFiles
      FROM dependencies
      WHERE repository_id = ? AND default_branch_hash = ?
        AND (source_id = ? OR target_id = ?)
      ORDER BY source_id, target_id
    `).all(repository.id, repository.default_branch_hash, mod.id, mod.id).map((edge) => ({
      source: edge.source,
      target: edge.target,
      viaFiles: JSON.parse(edge.viaFiles),
    }));

    const depLines = deps.slice(0, 12).map((edge) =>
      `  ${edge.source} -> ${edge.target} (via: ${edge.viaFiles.join(", ")})`,
    );
    sections.push([
      `Module "${mod.label}" (${mod.fileCount} files, ${mod.languages.join(", ") || "unknown"}):`,
      depLines.length ? depLines.join("\n") : "  No cross-module dependencies recorded.",
    ].join("\n"));

    const candidateFiles = [
      ...new Set(deps.flatMap((edge) => edge.viaFiles)),
      ...trackedFiles.filter((filePath) =>
        filePath === mod.id
        || filePath.startsWith(`${mod.id}/`)
        || filePath.startsWith(`src/${mod.id}/`)
        || filePath.startsWith(`packages/${mod.id}/`)
        || filePath.startsWith(`apps/${mod.id}/`),
      ),
    ];
    for (const filePath of candidateFiles.slice(0, 3)) {
      if (snippetFiles.has(filePath)) continue;
      const snippet = await readFileSnippet(repositoryPath, configPath, defaultRef, filePath);
      if (snippet) {
        snippetFiles.add(filePath);
        snippetBlocks.push(`[File ${filePath} (module: ${mod.id})]\n${snippet}`);
      }
    }
  }

  // 5. Dynamic keyword code search if snippet budget allows.
  if (snippetBlocks.length < 3 && keywords.length > 0) {
    const searched = await searchCodeSnippets(repositoryPath, configPath, defaultRef, keywords, trackedFiles);
    for (const item of searched) {
      if (snippetFiles.has(item.filePath)) continue;
      snippetFiles.add(item.filePath);
      snippetBlocks.push(`[File ${item.filePath} (${item.reason})]\n${item.snippet}`);
    }
  }

  if (snippetBlocks.length) {
    sections.push(`Source Snippets (from ${repository.default_branch}):\n${snippetBlocks.join("\n\n")}`);
  }

  // 6. Recent commits summary (lightweight fallback so history questions have anchors).
  const activeBranch = typeof selection?.branch === "string" && selection.branch.trim()
    ? selection.branch.trim()
    : null;
  const recentCommits = activeBranch
    ? database.prepare(`
        SELECT c.hash, c.author, c.committed_at AS committedAt, c.subject
        FROM commits c
        WHERE c.repository_id = ?
          AND EXISTS (
            SELECT 1 FROM commit_branches cb
            WHERE cb.repository_id = c.repository_id AND cb.commit_hash = c.hash AND cb.branch_name = ?
          )
        ORDER BY c.graph_order
        LIMIT 12
      `).all(repository.id, activeBranch)
    : database.prepare(`
        SELECT hash, author, committed_at AS committedAt, subject
        FROM commits
        WHERE repository_id = ?
        ORDER BY graph_order
        LIMIT 12
      `).all(repository.id);

  if (recentCommits.length) {
    const commitLines = recentCommits.map((c) => {
      const date = new Date(c.committedAt * 1000).toISOString().slice(0, 10);
      return `- ${c.hash.slice(0, 7)} (${date}, ${c.author || "unknown"}): ${c.subject}`;
    });
    sections.push(`Recent Commits${activeBranch ? ` on ${activeBranch}` : ""}:\n${commitLines.join("\n")}`);
  }

  // Assemble within MAX_CONTEXT_CHARS.
  let assembled = "";
  for (const section of sections) {
    const addition = assembled ? `\n\n${section}` : section;
    if (assembled.length + addition.length <= MAX_CONTEXT_CHARS) {
      assembled += addition;
    } else {
      const remaining = MAX_CONTEXT_CHARS - assembled.length;
      if (remaining > 200) {
        assembled += truncateText(addition, remaining);
      }
      break;
    }
  }

  return assembled;
}
