const COMMIT_HASH_PATTERN = /\b([a-f0-9]{7,40})\b/gi;

function buildGitHubBaseUrl(repositoryUrl) {
  if (typeof repositoryUrl !== "string") return null;
  let parsed;
  try {
    parsed = new URL(repositoryUrl);
  } catch {
    return null;
  }
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (
    parsed.protocol !== "https:"
    || parsed.hostname.toLowerCase() !== "github.com"
    || segments.length !== 2
  ) {
    return null;
  }
  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, "");
  return `https://github.com/${owner}/${repo}`;
}

export function resolveCommitReferences(database, repository, text) {
  const baseUrl = buildGitHubBaseUrl(repository?.url);
  if (!baseUrl || typeof text !== "string" || !text) return {};

  const candidates = new Set();
  for (const match of text.matchAll(COMMIT_HASH_PATTERN)) {
    candidates.add(match[1].toLowerCase());
  }
  if (candidates.size === 0) return {};

  const findMatches = database.prepare(`
    SELECT hash, subject
    FROM commits
    WHERE repository_id = ? AND hash LIKE ?
    LIMIT 2
  `);

  const commits = {};
  for (const candidate of candidates) {
    const rows = findMatches.all(repository.id, `${candidate}%`);
    // Only link when the prefix uniquely resolves to a real indexed commit.
    if (rows.length !== 1) continue;
    const commit = rows[0];
    if (!/^[a-f0-9]{40,64}$/i.test(commit.hash)) continue;
    commits[candidate] = {
      type: "commit",
      shortHash: commit.hash.slice(0, 7),
      hash: commit.hash,
      url: `${baseUrl}/commit/${commit.hash}`,
      subject: commit.subject || "",
    };
  }
  return commits;
}

/**
 * Resolves verified repository references mentioned in an LLM reply.
 * Structured by reference type so files, branches, etc. can be added later.
 */
export function resolveRepositoryReferences(database, repository, text) {
  return {
    commits: resolveCommitReferences(database, repository, text),
  };
}
