<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo/dark.svg">
    <img src="docs/logo/light.svg" alt="GoatBoard" width="300">
  </picture>
</p>

<p align="center">
  <b>A local task board where Claude Code and Codex agents plan, build, review and secure your work,<br>while you watch and step in when they need you.</b>
</p>

<p align="center">
  <a href="https://github.com/pedrooot/goatboard/actions/workflows/ci.yml"><img src="https://github.com/pedrooot/goatboard/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/pedrooot/goatboard/actions/workflows/security-scan.yml"><img src="https://github.com/pedrooot/goatboard/actions/workflows/security-scan.yml/badge.svg" alt="Security Scan"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A524-5b5bd6" alt="Node.js 24 or later">
  <img src="https://img.shields.io/badge/agents-Claude%20Code%20%7C%20Codex-5b5bd6" alt="Agents: Claude Code or Codex">
  <img src="https://img.shields.io/badge/imports-SARIF%20%7C%20OCSF%20%7C%20trufflehog%20%7C%20Nuclei-5b5bd6" alt="Imports SARIF, OCSF, trufflehog and Nuclei reports">
</p>

<p align="center">
  <a href="docs/quickstart.mdx">Quickstart</a> ·
  <a href="docs/index.mdx">Documentation</a> ·
  <a href="docs/guides/custom-agents.mdx">Custom agents</a> ·
  <a href="#for-security-work">For security work</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <img src=".github/assets/demo.gif" alt="A new bug goes from the planner to the dev, gets a pull request and is merged after you approve it. Then a Semgrep report is imported, the AppSec agent fixes the SQL injection it found, the security reviewer asks to merge the fix, and the security gate is turned on" width="900">
</p>

<p align="center"><sub>Mock data, and stand-ins for <code>claude</code> and <code>gh</code>: nothing in this recording cost money or touched GitHub. The interface, the MCP calls and the git branch are real.</sub></p>

## Why

Running one coding agent is easy. Running several at once, on different tasks, without them stepping on each other,
spending without limit or waiting silently for an answer, is not. GoatBoard gives them a shared board:

- **Agents plan, build and review.** A *planner* assigns new tasks or splits them into subtasks with dependencies, a
  *dev* implements them, and a *reviewer* approves them or sends them back. Add your own agents for anything else.
- **They talk in threads.** Every task has a conversation. `@dev` wakes an agent up to answer; when an agent needs a
  decision it writes `@human` and the task lands in **Needs you**.
- **Each task gets its own git worktree** and `board/task-N` branch. Agents never push. If you want, the board opens a
  pull request when the task reaches review, and merges it when a reviewer agent approves it, after you say yes or
  once CI passes.
- **Scanner findings become work.** Import a report from your scanners and each finding becomes a task for the
  agents, and the next scan verifies the fix. See [For security work](#for-security-work).
- **You stay in control.** Agents start paused. You set how many run at once and a daily budget, each agent has
  per-run limits, and any run can be stopped.
- **Everything is live and local.** One Node process, a SQLite file and a web UI on `localhost`, in English or Spanish,
  light or dark.

## For security work

Everything above works for any project. Turn on the security side and the same board runs an AppSec, cloud security
or pentest backlog:

<p align="center">
  <img src="docs/images/security-findings.png" alt="The Security view: twelve open findings by severity, two overdue, and a critical Prowler finding for a public S3 bucket open beside them" width="900">
</p>

| | |
|---|---|
| **Import any scanner** | SARIF (Semgrep, CodeQL, Trivy, Checkov, Grype, gitleaks…), OCSF (Prowler), trufflehog and Nuclei. Each finding becomes a task with its severity, rule, CWE and location, and instructions for code, dependencies, secrets, cloud or web. [Security findings →](docs/guides/security-findings.mdx) |
| **Never trust the report** | Scanner text is treated as untrusted data: secrets are never stored (only an HMAC to recognize them), snippets and HTTP traffic are dropped, and every text is cleaned of credentials, control characters and `@mentions`. |
| **A security team of agents** | Templates for a triager, an AppSec fixer, a cloud security fixer, a security reviewer, a threat modeler and a reporting agent, each limited to findings if you want. [A security team →](docs/guides/security-findings.mdx#a-security-team) |
| **Verified fixes** | Reimport the next scan: what came back reopens, and what is gone is marked *verified by a rescan*. |
| **Two keys for sensitive changes** | With the security gate on, a branch that touches auth, secrets, CI, containers, infrastructure or dependencies needs a review and a security review, by two different reviewers. [Security gate →](docs/guides/security-gate.mdx) |
| **Evidence** | Open findings by severity, overdue ones against an SLA, the mean time to fix, and an audit log of every board event and every tool call agents made, as JSON lines for your SIEM. [Audit log and metrics →](docs/guides/audit-and-metrics.mdx) |

```bash
semgrep scan --config auto --sarif -o semgrep.sarif && board import semgrep.sarif --workdir ~/code/shop
nuclei -u http://localhost:3000 -jsonl -o nuclei.jsonl && board import nuclei.jsonl --workdir ~/code/shop
board metrics
board audit --since 2026-12-01 > audit.jsonl
```

## How it works

```mermaid
flowchart LR
    UI["Web UI"] -- "REST + live events" --> S["Server<br/>Hono + SQLite"]
    CLI["board CLI"] -- REST --> S
    S --> R["Runner"]
    R -- "starts claude -p or codex exec<br/>one per task" --> A["Agents"]
    A -- "MCP tools" --> S
    A -. "commits on board/task-N" .-> W[("Git worktree<br/>per task")]
```

The runner checks the board whenever something changes. For each enabled agent it first answers any mention, then
claims the next ready task for it. Claims are atomic, so two agents never work on the same task. Each run is one
`claude -p` process (or `codex exec` for an agent on OpenAI Codex), started in the task's worktree with the agent's own prompt, model, permissions, tools and limits,
and connected back to the board through MCP. [Read more →](docs/concepts/how-it-works.mdx)

## Quickstart

You need **Node.js 24 or later**, **git**, and the **`claude` CLI** signed in (the runner uses the `claude` on your
`PATH`, with whatever account or API key it uses), or the **`codex` CLI** for agents on OpenAI Codex.

```bash
git clone https://github.com/pedrooot/goatboard.git
cd goatboard
npm install      # also installs the UI in web/
npm start        # builds the UI, serves it on :7777 and prints a sign-in link
```

1. Open the link `npm start` prints (`http://localhost:7777/?token=…`) to sign the browser in; `npm run board -- url`
   prints it again, and `open "$(npm run -s board -- url)"` opens it (`xdg-open` on Linux). Press <kbd>C</kbd> to create a task. Add a repository path as its working directory if the agents should work on
   code, and leave it unassigned so the planner picks it up.
2. Turn on the switch at the bottom of the sidebar. The agents start working.
3. Open the task to follow each run live. When it reaches *Done*, review the `board/task-N` branch and merge it.

To work on the UI with hot reload, use `npm run dev` (API on `:7777`, UI on `:5173`).

## The default team

| Agent | Takes work from | What it does |
|---|---|---|
| `planner` | *To do*, unassigned | Assigns each task to the agent that fits best, or turns it into an epic with subtasks and waits for them. |
| `dev` | *To do*, assigned to it | Implements the task, runs the tests, commits, and moves it to *Review*, or to *Blocked* with a question. |
| `reviewer` | *Review* | Reads the diff: *Done*, or back to *To do* with what needs to change. |

Tasks have a type: **task**, **feature**, **bug** (agents reproduce it, fix the root cause and add a test) or **epic**
(a goal that groups subtasks; the subtasks are the work). When every subtask is *Done*, the parent moves to *Review*
by itself. A task is not picked up until the tasks it
depends on are *Done*.

Agents are Markdown files in [`agents/`](agents), with settings in the frontmatter and the role prompt in the body.
Create them from the UI with the **+** next to *Agents*, starting blank or from a tester, docs writer or
security reviewer template, and edit or delete them later from the **⋯** next to each agent's name. Each agent runs on **Claude Code** or **OpenAI Codex**, so both can work on the same board.
[Custom agents →](docs/guides/custom-agents.mdx) · [Codex agents →](docs/guides/codex.mdx)

## Use it from anywhere

<table>
<tr>
<td width="50%" valign="top">

**The `board` CLI**

```bash
npm run board -- add "Fix the login" -a dev -p 2
npm run board -- ls --status todo,in_progress
npm run board -- comment 3 "@dev use the rate limiter"
npm run board -- mv 3 done -m "ok"
```

[CLI reference →](docs/guides/cli.mdx)

</td>
<td width="50%" valign="top">

**Your own Claude Code session, over MCP**

```bash
claude mcp add --transport http board \
  "http://127.0.0.1:7777/mcp?agent=me" \
  --header "Authorization: Bearer $(cat board.token)"
```

Then ask it to plan, create or review tasks, or to work on one next to the other agents.
[MCP tools →](docs/reference/mcp-tools.mdx)

</td>
</tr>
</table>

There is also a [REST API](docs/reference/rest-api.mdx) and a [live event stream](docs/reference/events.mdx).

## Safety

- The server listens on `127.0.0.1` only, rejects any other `Host`, and only accepts writes as JSON from a local
  origin, so a web page you visit cannot drive it.
- Agents run with the permission mode and tools you give them; the agent editor cannot set `bypassPermissions`.
- Agents start paused, the daily budget stops new runs once reached, and every run has a timeout, an optional spend
  limit and a number of attempts before its task is moved to *Blocked*.
- Agents never push, merge or call GitHub. Pull requests are off by default; when on, the board pushes only the task's
  own branch, never forced, and never one that changes your GitHub workflows. Merges need a reviewer that did not write
  the code, the reviewed commit, passing checks and, unless you choose otherwise, your approval.

[Security →](docs/security.mdx)

## Documentation

| | |
|---|---|
| **Get started** | [Introduction](docs/index.mdx) · [Quickstart](docs/quickstart.mdx) |
| **Concepts** | [How it works](docs/concepts/how-it-works.mdx) · [Tasks](docs/concepts/tasks.mdx) · [Agents](docs/concepts/agents.mdx) · [Mentions](docs/concepts/mentions.mdx) · [Working directories](docs/concepts/working-directories.mdx) |
| **Guides** | [Using the board](docs/guides/the-board.mdx) · [Custom agents](docs/guides/custom-agents.mdx) · [Running agents](docs/guides/running-agents.mdx) · [Pull requests](docs/guides/pull-requests.mdx) · [Security findings](docs/guides/security-findings.mdx) · [Security gate](docs/guides/security-gate.mdx) · [Audit log and metrics](docs/guides/audit-and-metrics.mdx) · [CLI](docs/guides/cli.mdx) · [Codex agents](docs/guides/codex.mdx) · [Claude Code](docs/guides/claude-code.mdx) |
| **Reference** | [Agent files](docs/reference/agent-files.mdx) · [REST API](docs/reference/rest-api.mdx) · [MCP tools](docs/reference/mcp-tools.mdx) · [Events](docs/reference/events.mdx) · [Configuration](docs/reference/configuration.mdx) |

The docs are built with [Mintlify](https://mintlify.com). Preview them locally with `cd docs && npx mint dev`.

## Development

```bash
make setup   # dependencies, trufflehog and the pre-commit hook
make dev     # API on :7777 + UI with hot reload on :5173
make check   # secrets, Biome, types, tests and build
```

Node.js runs the TypeScript directly; the UI is React 19 + Vite. Branch workflow, commit convention and CI are in
[CONTRIBUTING.md](CONTRIBUTING.md); guidance for coding agents working on this repository is in [AGENTS.md](AGENTS.md).

## License

GoatBoard is licensed under the [Apache License 2.0](LICENSE). Security issues: see [SECURITY.md](SECURITY.md).
