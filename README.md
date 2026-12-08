![gitxplain logo animation](frontend/assets/gitXplain_logo_animation_.webp)

# GitXplain

GitXplain is a local web app for exploring public GitHub repository history.
It validates and clones repositories, indexes commit history and supported
source imports, and renders interactive commit and module dependency graphs.

## Requirements

- Node.js 20 or newer
- Git installed and available on `PATH`
- Internet access for the initial clone

## Run locally

From the project root:

```powershell
npm install
npm start
```

Open `http://127.0.0.1:8000`. Enter a public repository URL such as
`https://github.com/owner/repository`. Repositories are cached under `data/`
using a hash of the normalized URL. When a cached repository is submitted,
GitXplain checks all remote branch tips before reusing its index. Changed refs
are fetched and re-indexed; if GitHub cannot be checked, the saved copy is
shown with its last-synced time. Use **Refresh** in the dashboard to check
again.

Run the backend tests with:

```powershell
npm test
```

## Current backend API

- `GET /api/health` reports whether the server is running.
- `POST /api/repos` accepts `{ "url": "https://github.com/owner/repository" }`
  and returns a repository ID.
- `GET /api/repos/:id/progress` streams progress and the final clone summary
  using Server-Sent Events.
- `GET /api/repos/:id/graph` returns paginated commits, parent hashes, and
  branch memberships. Optional query parameters are `branch`, `q`, `limit`,
  and `offset`.
- `GET /api/repos/:id/commits/:hash` returns the full commit message and
  parent/branch details.
- `GET /api/repos/:id/modules` returns modules and detected dependency edges.
- `GET /api/repos/:id/modules/:moduleId` returns a module and the source files
  that provide import evidence for its dependencies.

API responses disable HTTP caching. Module and dependency data are keyed to
the current default-branch tip; commit records remain keyed by commit hash.

Commit history is read from Git across all commits on up to 10 branches. The
graph API paginates results (250 commits per page by default); there is no
per-branch commit-count cap. Module relationships are extracted from relative JavaScript and
TypeScript imports, Python imports, and Java imports on the default branch.
Only tracked source files are examined; generated, vendored, test, and fixture
directories are excluded. Detected edges retain the importing file paths as
evidence. Clone and graph data are cached in the ignored `data/` directory.

## Backend status

Commit and dependency data are persisted in SQLite. The commit graph supports
branch filtering, text search, pagination, zoom, fullscreen, and commit
selection. The Cytoscape dependency map supports module selection and shows
the files that provide import evidence. Explanations and AI chat are not
implemented; chat remains disabled until an LLM provider is selected and
configured.

Repository content is not executed. Git commands receive argument arrays,
Git credential helpers are disabled for remote requests, and repository
clones are stored locally in the ignored `data/` directory.
