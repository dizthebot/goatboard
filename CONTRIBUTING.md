# Contributing

## Prerequisites

- Node.js 24 or later (`.nvmrc` pins the version CI uses: 26). The server uses
  `node:sqlite` and runs TypeScript directly, so there is no build step for it.
- Git and Make
- The `claude` CLI, only to let the runner launch real agents

## Setup

```bash
git clone https://github.com/pedrooot/goatboard.git
cd goatboard

# Dependencies, trufflehog and the pre-commit hook
make setup

make test
make start   # http://localhost:7777
```

`make setup` runs `npm ci` (which also installs `web/`), installs trufflehog at
the version CI pins into `~/.local/bin` (override with `TOOLS_BIN=...`), and
enables the pre-commit hook. The hook checks the staged content for secrets,
then runs Biome, the type checker and the tests on a copy of what you are
committing. `shellcheck` is optional locally (`brew install shellcheck`); CI
runs it on `scripts/` and `.githooks/`.

### Dev Container

`.devcontainer/devcontainer.json` provides Node.js 26 for VS Code Dev Containers
or GitHub Codespaces and forwards ports 7777 and 5173. It runs
`make install tools` when the container is created but not `make hooks`: run it
yourself if you want the pre-commit checks.

## Development workflow

### 1. Create a branch

```bash
git switch -c feat/short-description
```

### 2. Make changes

```bash
make dev        # API on :7777 + UI with hot reload on :5173
```

- **Formatting and lint**: Biome (`biome.json`) covers the server and the UI.
  `make fmt` formats and applies safe fixes, `make lint` checks like CI does.
  Editors with the Biome extension format on save (`.vscode/settings.json`).
- **Types**: `make typecheck` checks `src/` and `web/`.
- **Tests**: `node:test`, next to the code as `src/**/*.test.ts`. Tests that
  touch the database point `BOARD_DB` at a temporary file before importing
  `db.ts`. Add tests for new board rules and runner behaviour.
- **UI**: check changes in the browser in both themes and both languages.
- **Agents**: the runner starts paused. To exercise it without spending
  money, put a fake `claude` script first on your `PATH` that prints
  stream-json lines.

### 3. Check

```bash
make check      # secrets, Biome, types, tests, build
make coverage   # tests with a coverage report
```

### 4. Commit

Commits follow [Conventional Commits](https://www.conventionalcommits.org):
`type(scope): summary`, subject line of at most 60 characters, imperative mood.
The scope is the area touched (`board`, `runner`, `mcp`, `ui`, `cli`, `ci`,
`dev`, `docs`...):

```
feat(runner): retry a failed run with backoff

- Wait 30s, then 2m, before claiming the task again
- Record each attempt in the thread

Closes #12
```

Types: `feat`, `fix`, `docs`, `test`, `refactor`, `perf`, `chore`, `ci` and
`deps` (what Dependabot uses). CI rejects a pull request whose commits or title
do not follow the format (`scripts/check-commits.sh`).

### 5. Push and open a pull request

```bash
git push -u origin feat/short-description
gh pr create
```

The template (`.github/pull_request_template.md`) pre-fills the description and
checklist.

## Continuous integration

CI (`.github/workflows/ci.yml`) runs only what the diff needs. On a pull
request that touches the code, `package*.json`, `biome.json`, `Makefile`,
`scripts/`, `.githooks/` or the workflow itself:

| Job | What it runs |
|---|---|
| Conventional Commits | every commit subject and the PR title |
| Lint | shellcheck, `biome ci`, type check |
| Test | `node --test` with coverage (minimum 60% of lines) |
| Build | the UI build, then starts the server and checks it answers |
| Audit | `npm audit --audit-level=high` on both lockfiles |

A push to `main` re-runs Test and Build. Security Scan
(`.github/workflows/security-scan.yml`) always runs trufflehog over the history,
and zizmor when a workflow changes. Dependabot opens weekly grouped updates for
npm (root and `web/`) and GitHub Actions. A skipped job counts as passed.
