export function getRepositoryInsights(database, repository) {
  const summary = database.prepare(`
    SELECT
      COUNT(*) AS totalCommits,
      COUNT(DISTINCT NULLIF(TRIM(author), '')) AS contributorCount,
      MIN(committed_at) AS firstCommitAt,
      MAX(committed_at) AS latestCommitAt
    FROM commits
    WHERE repository_id = ?
  `).get(repository.id);

  const branches = database.prepare(`
    SELECT name, commit_count AS commitCount
    FROM branches
    WHERE repository_id = ?
    ORDER BY commit_count DESC, name
  `).all(repository.id);
  const contributors = database.prepare(`
    SELECT author AS name, COUNT(*) AS commitCount
    FROM commits
    WHERE repository_id = ? AND NULLIF(TRIM(author), '') IS NOT NULL
    GROUP BY author
    ORDER BY commitCount DESC, name COLLATE NOCASE
    LIMIT 8
  `).all(repository.id);
  const monthlyActivity = database.prepare(`
    WITH monthly AS (
      SELECT
        strftime('%Y-%m', committed_at, 'unixepoch') AS month,
        COUNT(*) AS commitCount
      FROM commits
      WHERE repository_id = ?
      GROUP BY month
    )
    SELECT month, commitCount
    FROM monthly
    ORDER BY month DESC
    LIMIT 12
  `).all(repository.id).reverse();
  const activityWindowEndDate = new Date();
  activityWindowEndDate.setUTCHours(0, 0, 0, 0);
  const activityWindowStartDate = new Date(activityWindowEndDate);
  activityWindowStartDate.setUTCDate(activityWindowStartDate.getUTCDate() - 364);
  activityWindowStartDate.setUTCDate(
    activityWindowStartDate.getUTCDate() - activityWindowStartDate.getUTCDay(),
  );
  const dailyActivity = database.prepare(`
    SELECT
      strftime('%Y-%m-%d', committed_at, 'unixepoch') AS day,
      COUNT(*) AS commitCount
    FROM commits
    WHERE repository_id = ? AND committed_at >= ? AND committed_at < ?
    GROUP BY day
    ORDER BY day
  `).all(
    repository.id,
    activityWindowStartDate.getTime() / 1000,
    activityWindowEndDate.getTime() / 1000 + 24 * 60 * 60,
  );
  const modules = database.prepare(`
    SELECT id, label, file_count AS fileCount, languages
    FROM modules
    WHERE repository_id = ? AND default_branch_hash = ?
    ORDER BY file_count DESC, label
  `).all(repository.id, repository.default_branch_hash)
    .map((module) => ({
      id: module.id,
      label: module.label,
      fileCount: module.fileCount,
      languages: JSON.parse(module.languages),
    }));
  const dependencyCount = database.prepare(`
    SELECT COUNT(*) AS count
    FROM dependencies
    WHERE repository_id = ? AND default_branch_hash = ?
  `).get(repository.id, repository.default_branch_hash).count;
  const languageModules = new Map();
  for (const module of modules) {
    for (const language of module.languages) {
      languageModules.set(language, (languageModules.get(language) || 0) + 1);
    }
  }

  return {
    summary: {
      totalCommits: summary.totalCommits,
      contributorCount: summary.contributorCount,
      branchCount: branches.length,
      moduleCount: modules.length,
      sourceFileCount: modules.reduce((count, module) => count + module.fileCount, 0),
      dependencyCount,
      firstCommitAt: summary.firstCommitAt,
      latestCommitAt: summary.latestCommitAt,
      activeMonthCount: monthlyActivity.length,
    },
    monthlyActivity,
    activityWindowStart: activityWindowStartDate.toISOString().slice(0, 10),
    activityWindowEnd: activityWindowEndDate.toISOString().slice(0, 10),
    dailyActivity,
    contributors,
    branches,
    modules,
    languageModules: [...languageModules.entries()]
      .map(([name, moduleCount]) => ({ name, moduleCount }))
      .sort((left, right) => right.moduleCount - left.moduleCount || left.name.localeCompare(right.name)),
  };
}
