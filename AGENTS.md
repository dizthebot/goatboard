# AGENTS.md

This file provides guidance for coding agents (Claude Code, Codex, Cursor and
others) working on this project.

## Project overview

**GoatBoard** (repository and package name: `goatboard`) is a local kanban board for
coordinating coding agents. People or agents create tasks; agents claim them,
talk to each other in each task's thread with `@mentions`, and move them across
the columns. A runner launches `claude -p` (or `codex exec`, `gemini -p`, `opencode run`, `copilot -p`, `cursor-agent -p`) for each task in its own git
worktree, and a React UI shows everything live. An opt-in security layer turns
scanner reports into tasks, gates sensitive changes behind a second review and
exports an audit log; general use stays unchanged.

Not to be confused with the agents the board *runs* (`agents/*.md`): this file
is for agents that change the board's own code.

## Tech stack

- **Runtime**: Node.js 24+ (`.nvmrc`: 26), TypeScript executed directly by Node
  (type stripping): only erasable syntax, no enums or parameter properties,
  imports with the `.ts` extension
- **Server**: Hono on `@hono/node-server`, `node:sqlite`, SSE for live updates
- **Agents' API**: MCP over streamable HTTP (`@modelcontextprotocol/sdk`)
- **UI**: React 19 + Vite in `web/`, plain CSS with design tokens
- **Tests**: `node:test`, `node:assert/strict`
- **Lint/format**: Biome (`biome.json`)

## Project structure

```
src/
├── db.ts          # SQLite schema and every board rule: claims, leases, deps, wakeups, runs
├── hosts.ts       # which Host names the server answers to (localhost + BOARD_ALLOWED_HOSTS)
├── server.ts      # REST API, SSE stream, /mcp, serves web/dist; binds 127.0.0.1 only
├── mcp.ts         # MCP tools for agents (identity from ?agent=&role=)
├── runner.ts      # Schedules and launches claude -p / codex exec / gemini -p / opencode run / copilot -p / cursor-agent -p, worktrees, limits, log parsing
├── agents.ts      # Parses agents/*.md (frontmatter + role prompt)
├── findings.ts    # Scanner reports (SARIF, OCSF, trufflehog, Nuclei) into tasks; verification; metrics
├── gate.ts        # Security gate: sensitive files, two keys from two reviewers
├── audit.ts       # Audit log export (JSONL), redacted
├── notify.ts      # Notifications: what needs the person, live `notification` events, the webhook
├── gitlab.ts      # GitLab merge requests through glab api, for github.ts; GitLab CI files
├── remote.ts      # ssh:// workdirs: BOARD_SSH_HOSTS, the board's clone of each (.mirrors/)
├── diff.ts        # A task's changes for the panel: the branch's diff, with the board's own safe git
├── cli.ts         # `board` CLI over the REST API
└── *.test.ts      # Tests next to the code
agents/            # The agents the runner launches (planner, dev, reviewer)
web/src/           # UI: App.tsx, api.ts, index.css
.githooks/         # pre-commit and the secret scan
scripts/           # check-commits.sh (Conventional Commits)
```

Runtime state, all ignored by git: `board.db`, `logs/`, `.worktrees/`,
`workspaces/`, `web/dist/`.

## Commands

```bash
make dev         # API :7777 + UI with hot reload :5173
make check       # secrets, Biome, types, tests, build: run before committing
make fmt         # format + safe fixes
make test
```

## Conventions

- Board rules live in `db.ts` and must stay atomic: a claim is one
  `UPDATE … RETURNING` inside `BEGIN IMMEDIATE`. Every change emits an event on
  `bus` so the UI and the runner react; keep that when you add one.
- Agents never push or merge, and never get `gh` or `glab`. Only `github.ts` talks
  to GitHub, and to GitLab through `gitlab.ts` (picked by `origin`'s URL), with the
  person's credentials, for a task's own `board/task-N` branch, and only when the
  `pull_requests` setting allows it. Agents can only ask for a
  merge (`merge_task`); keep every check in `requestMerge`/`mergeOne`, server-side.
- Scanner reports (`findings.ts`) are untrusted: never store a secret (only an
  HMAC of it), drop snippets, requests and responses, and pass every text
  through `clean()`. Findings become tasks through `createTask`, nothing else.
- `ssh://` workdirs reach only hosts in `BOARD_SSH_HOSTS`, with `ssh` in batch
  mode, and only through remote.ts (parsed and rebuilt, never passed raw). The
  board never runs commands on those hosts: it clones, fetches and pushes.
- The notification webhook URL is a credential: never return it whole, never
  put it in an event (`setSetting`'s `shown`), and send a webhook nothing but
  the kind, the task's id and `clean()`ed title, the actor and a link.
- The server only listens on 127.0.0.1 and rejects other `Host` headers, except
  the exact names the person lists in `BOARD_ALLOWED_HOSTS` (hosts.ts), for a
  tunnel or proxy they run. Do not loosen that further (no other bind address,
  no patterns): the API can start processes on this machine.
- Tests that import `db.ts` set `process.env.BOARD_DB` to a temporary file
  first. Never point tests at the real `board.db`.
- Do not launch real agents in tests or CI; use a fake `claude` (or `codex`, `gemini`, `opencode`, `copilot`, `cursor-agent`) on `PATH`.
- UI changes: check both themes and both languages when those exist.
- Commits: Conventional Commits, `type(scope): summary`, at most 60 characters
  (see CONTRIBUTING.md).
