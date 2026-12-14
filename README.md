# GoatBoard

A homemade kanban board for coordinating Claude Code agents. You (or an agent) create tasks; agents pick them up, talk to
each other in each task's thread with `@mentions` and update their status, while a local UI shows everything live.

```
UI (React) ──REST+SSE──► server (Hono + SQLite) ◄──MCP── agents (claude -p)
                                 │
                              runner: launches one agent per task, each in its own git worktree
```

**Documentation:** the full docs, with a demo video, are in [`docs/`](docs/index.mdx) and are published with
Mintlify. Preview them locally with `cd docs && npx mint dev`.

## Getting started

```bash
npm install          # also installs web/
npm start            # builds the UI and serves everything on http://localhost:7777
# or, to work on the UI with hot reload:
npm run dev          # API on :7777 + UI on http://localhost:5173
```

The **runner starts paused**. Turn it on with the switch in the header when you want the agents to work on their own.

The UI is available in English and Spanish, with light, dark and system themes.

## Default workflow

| Column | Who moves it |
|---|---|
| **To do**, unassigned | `planner` picks it up: a small task is assigned to `dev`; a large one is split into subtasks (with dependencies) and the parent is left in *Blocked* |
| **To do**, assigned to `dev` | `dev` picks it up → *In progress* → works in the worktree, commits → *Review* (or *Blocked* + `@human` when in doubt) |
| **Review** | `reviewer` reads the diff: *Done*, or back to *To do* with what needs to change |
| Parent with subtasks | moves to *Review* on its own once every subtask is *Done* |

- **Dependencies**: a task is not picked up until the tasks it depends on are *Done*.
- **Mentions**: `@dev`, `@planner` or `@reviewer` in a comment wakes that agent up to answer in the thread.
  `@human` shows up in the UI's **@human** inbox.
- **Working directory**: if it is a git repository, each root task gets its own worktree at `.worktrees/<repo>-task-N`,
  on branch `board/task-N`, shared by its subtasks and its review. Nothing is ever pushed or merged: that is up to you.
  Without a directory, `workspaces/task-N` is used.

## Agents

Each file in `agents/*.md` is an agent; they reload on save. You can also create and edit them from the UI:
the **+** next to *Agents* in the sidebar, the gear on an agent's page, or ⌘K → "New agent". The editor writes the
same files, and starts from a blank agent or a template (tester, docs writer, security reviewer).

Frontmatter fields:

| Field | What it is |
|---|---|
| `name`, `role` | identity; tasks assigned to either one are theirs |
| `description` | one line on what it is for; the planner reads it (via `list_agents`) to choose an assignee |
| `picks` | `todo` or `review`: which column it takes work from |
| `unassigned` | `true` = also picks up unassigned tasks |
| `model` | `sonnet`, `opus`, … |
| `permission_mode`, `allowed_tools` | `claude -p` permissions (anything not allowed is denied automatically) |
| `timeout_min`, `max_budget_usd`, `max_attempts` | per-run limits; after `max_attempts` failures the task moves to *Blocked* |
| `enabled` | `false` to turn it off |

The body of the file is its role prompt.

## Safety and limits

- The server only listens on `127.0.0.1` and rejects requests with any other `Host`. Writes must be JSON and
  come from a local origin (or no browser at all), so a web page you visit cannot change the board or its agents.
- The agent editor cannot set `bypassPermissions`; it validates names, limits and tools before writing a file.
- In the header: how many agents run at once, the daily budget in USD (once reached, no more agents are launched)
  and **Stop all**. Each run also has its own **Stop** button (the task moves to *Blocked*).
- Leases: the runner renews a claimed task every minute; if an agent dies, the task goes back to *To do* after 10 minutes.
  When the server restarts, runs that were in progress are marked as lost and their tasks are released.
- Mention loops: at most 5 wake-ups per agent and task; after that `@human` is notified.

## Using it from outside

**CLI** (with the server running):

```bash
npm run board -- add "Fix the login" -d "..." -a dev -p 2
npm run board -- ls --status todo,in_progress
npm run board -- show 3
npm run board -- comment 3 "@dev use library X"
npm run board -- mv 3 done -m "ok"
```

**From your own Claude Code session** (to work with the board yourself, or as one more agent):

```bash
claude mcp add --transport http board "http://127.0.0.1:7777/mcp?agent=me"
```

MCP tools: `whoami`, `list_tasks`, `get_task`, `claim_task`, `update_task`, `comment`, `create_task`,
`heartbeat`, `inbox`, `list_agents`.

## Development

```bash
make setup   # dependencies, trufflehog and the pre-commit hook
make dev     # API on :7777 + UI with hot reload on :5173
make check   # secrets, Biome, types, tests and build
make help    # every target
```

Branch workflow, commit convention and what CI checks: [CONTRIBUTING.md](CONTRIBUTING.md).
Guidance for agents working on the board's own code: [AGENTS.md](AGENTS.md).

## Files

- `src/db.ts`: SQLite (`board.db`), board rules and events
- `src/server.ts`: REST API, SSE, MCP and the built UI
- `src/mcp.ts`: MCP tools for the agents
- `src/runner.ts`: launches and watches the `claude -p` runs: worktrees, retries, limits and logs (`logs/*.jsonl`)
- `src/cli.ts`: the `board` CLI
- `web/`: UI (Vite + React)
