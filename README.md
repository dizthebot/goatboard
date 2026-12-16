<p align="center">
  <img src="docs/logo/light.svg#gh-light-mode-only" alt="GoatBoard" width="300">
  <img src="docs/logo/dark.svg#gh-dark-mode-only" alt="GoatBoard" width="300">
</p>

<p align="center">
  <b>A local task board where Claude Code, Codex, Gemini CLI, OpenCode, Copilot CLI and Cursor CLI agents plan, build, review and secure your work,<br>while you watch and step in when they need you.</b>
</p>

<p align="center">
  <a href="https://github.com/pedrooot/goatboard/actions/workflows/ci.yml"><img src="https://github.com/pedrooot/goatboard/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/pedrooot/goatboard/actions/workflows/security-scan.yml"><img src="https://github.com/pedrooot/goatboard/actions/workflows/security-scan.yml/badge.svg" alt="Security Scan"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A524-5b5bd6" alt="Node.js 24 or later">
  <img src="https://img.shields.io/badge/agents-Claude%20Code%20%7C%20Codex%20%7C%20Gemini%20CLI%20%7C%20OpenCode%20%7C%20Copilot%20CLI%20%7C%20Cursor%20CLI-5b5bd6" alt="Agents: Claude Code, Codex, Gemini CLI, OpenCode, Copilot CLI or Cursor CLI">
  <img src="https://img.shields.io/badge/imports-SARIF%20%7C%20OCSF%20%7C%20trufflehog%20%7C%20Nuclei-5b5bd6" alt="Imports SARIF, OCSF, trufflehog and Nuclei reports">
</p>

<p align="center">
  <a href="https://goatboard.mintlify.site/quickstart">Quickstart</a> ·
  <a href="https://goatboard.mintlify.site">Documentation</a> ·
  <a href="https://goatboard.mintlify.site/guides/custom-agents">Custom agents</a> ·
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
- **You see what changed.** Every task's panel shows its branch's diff, file by file, with sensitive files tagged; while
  a merge waits for your yes, exactly the commit that was reviewed.
- **They talk in threads.** Every task has a conversation. `@dev` wakes an agent up to answer; when an agent needs a
  decision it writes `@human` and the task lands in **Needs you**.
- **Each task gets its own git worktree** and `board/task-N` branch, on a repository here or on a server over SSH
  ([Remote servers](https://goatboard.mintlify.site/guides/remote-servers)). Agents never push. If you want, the board opens a
  pull request on GitHub, or a merge request on GitLab, when the task reaches review, and merges it when a reviewer
  agent approves it, after you say yes or once CI passes.
- **Scanner findings become work.** Import a report from your scanners and each finding becomes a task for the
  agents, and the next scan verifies the fix. See [For security work](#for-security-work).
- **You stay in control.** Agents start paused. You set how many run at once, a daily budget and a daily token limit
  per engine (for Codex and Gemini CLI, which report tokens, not cost), each agent has per-run limits, and any run can
  be stopped. When an agent needs you, a merge waits for your yes or the budget runs
  out, the board tells you: a desktop notification, or a message in Slack, Discord or any webhook.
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
| **Import any scanner** | SARIF (Semgrep, CodeQL, Trivy, Checkov, Grype, gitleaks…), OCSF (Prowler), trufflehog and Nuclei. Each finding becomes a task with its severity, rule, CWE and location, and instructions for code, dependencies, secrets, cloud or web. [Security findings →](https://goatboard.mintlify.site/guides/security-findings) |
| **Never trust the report** | Scanner text is treated as untrusted data: secrets are never stored (only an HMAC to recognize them), snippets and HTTP traffic are dropped, and every text is cleaned of credentials, control characters and `@mentions`. |
| **A security team of agents** | Templates for a triager, an AppSec fixer, a cloud security fixer, a security reviewer, a threat modeler and a reporting agent, each limited to findings if you want. [A security team →](https://goatboard.mintlify.site/guides/security-findings#a-security-team) |
| **Verified fixes** | Reimport the next scan: what came back reopens, and what is gone is marked *verified by a rescan*. |
| **Two keys for sensitive changes** | With the security gate on, a branch that touches auth, secrets, CI, containers, infrastructure or dependencies needs a review and a security review, by two different reviewers. [Security gate →](https://goatboard.mintlify.site/guides/security-gate) |
| **Evidence** | Open findings by severity, overdue ones against an SLA, the mean time to fix, and an audit log of every board event and every tool call agents made, as JSON lines for your SIEM. [Audit log and metrics →](https://goatboard.mintlify.site/guides/audit-and-metrics) |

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
    R -- "starts claude -p, codex exec,<br/>gemini -p, opencode run,<br/>copilot -p or cursor-agent -p, one per task" --> A["Agents"]
    A -- "MCP tools" --> S
    A -. "commits on board/task-N" .-> W[("Git worktree<br/>per task")]
```

The runner checks the board whenever something changes. For each enabled agent it first answers any mention, then
claims the next ready task for it. Claims are atomic, so two agents never work on the same task. Each run is one
`claude -p` process (or `codex exec`, `gemini -p`, `opencode run`, `copilot -p` or `cursor-agent -p` for an agent on OpenAI Codex, Gemini CLI, OpenCode, GitHub Copilot CLI or Cursor CLI), started in the task's worktree with the agent's own prompt, model, permissions, tools and limits,
and connected back to the board through MCP. [Read more →](https://goatboard.mintlify.site/concepts/how-it-works)

## Quickstart

You need **Node.js 24 or later**, **git**, and the **`claude` CLI** signed in (the runner uses the `claude` on your
`PATH`, with whatever account or API key it uses), the **`codex` CLI** for agents on OpenAI Codex, the **`gemini` CLI** for agents on Gemini CLI, the **`opencode` CLI** for agents on OpenCode, the **`copilot` CLI** for agents on GitHub Copilot CLI, or the **`cursor-agent` CLI** for agents on Cursor CLI.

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
security reviewer template, and edit or delete them later from the **⋯** next to each agent's name. Each agent runs on **Claude Code**, **OpenAI Codex**, **Gemini CLI**, **OpenCode**, **GitHub Copilot CLI** or **Cursor CLI** (both previews), and all can work on the same board.
[Custom agents →](https://goatboard.mintlify.site/guides/custom-agents) · [Codex agents →](https://goatboard.mintlify.site/guides/codex) · [Gemini CLI agents →](https://goatboard.mintlify.site/guides/gemini) · [OpenCode agents →](https://goatboard.mintlify.site/guides/opencode) · [Copilot CLI agents →](https://goatboard.mintlify.site/guides/copilot) · [Cursor CLI agents →](https://goatboard.mintlify.site/guides/cursor)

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

[CLI reference →](https://goatboard.mintlify.site/guides/cli)

</td>
<td width="50%" valign="top">

**Your own Claude Code session, over MCP**

```bash
claude mcp add --transport http board \
  "http://127.0.0.1:7777/mcp?agent=me" \
  --header "Authorization: Bearer $(cat board.token)"
```

Then ask it to plan, create or review tasks, or to work on one next to the other agents.
[MCP tools →](https://goatboard.mintlify.site/reference/mcp-tools)

</td>
</tr>
</table>

There is also a [REST API](https://goatboard.mintlify.site/reference/rest-api) and a [live event stream](https://goatboard.mintlify.site/reference/events).

## Safety

- The server listens on `127.0.0.1` only, rejects any other `Host`, and only accepts writes as JSON from a local
  origin, so a web page you visit cannot drive it. To use it from your phone or another machine, put an SSH tunnel or
  Tailscale in front of it ([Remote access](https://goatboard.mintlify.site/guides/remote-access)).
- Agents run with the permission mode and tools you give them; the agent editor cannot set `bypassPermissions`.
- Agents start paused, the daily budget stops new runs once reached, and every run has a timeout, an optional spend
  limit and a number of attempts before its task is moved to *Blocked*.
- Agents never push, merge or call GitHub or GitLab. Pull requests are off by default; when on, the board pushes only
  the task's own branch, never forced, and never one that changes your CI (GitHub workflows, GitLab pipelines). Merges need a reviewer that did not write
  the code, the reviewed commit, passing checks and, unless you choose otherwise, your approval.

[Security →](https://goatboard.mintlify.site/security)

## Documentation

| | |
|---|---|
| **Get started** | [Introduction](https://goatboard.mintlify.site) · [Quickstart](https://goatboard.mintlify.site/quickstart) |
| **Concepts** | [How it works](https://goatboard.mintlify.site/concepts/how-it-works) · [Tasks](https://goatboard.mintlify.site/concepts/tasks) · [Agents](https://goatboard.mintlify.site/concepts/agents) · [Mentions](https://goatboard.mintlify.site/concepts/mentions) · [Working directories](https://goatboard.mintlify.site/concepts/working-directories) |
| **Guides** | [Using the board](https://goatboard.mintlify.site/guides/the-board) · [Custom agents](https://goatboard.mintlify.site/guides/custom-agents) · [Running agents](https://goatboard.mintlify.site/guides/running-agents) · [Pull requests](https://goatboard.mintlify.site/guides/pull-requests) · [Notifications](https://goatboard.mintlify.site/guides/notifications) · [Security findings](https://goatboard.mintlify.site/guides/security-findings) · [Security gate](https://goatboard.mintlify.site/guides/security-gate) · [Audit log and metrics](https://goatboard.mintlify.site/guides/audit-and-metrics) · [CLI](https://goatboard.mintlify.site/guides/cli) · [Codex agents](https://goatboard.mintlify.site/guides/codex) · [Gemini CLI agents](https://goatboard.mintlify.site/guides/gemini) · [OpenCode agents](https://goatboard.mintlify.site/guides/opencode) · [Copilot CLI agents](https://goatboard.mintlify.site/guides/copilot) · [Cursor CLI agents](https://goatboard.mintlify.site/guides/cursor) · [Claude Code](https://goatboard.mintlify.site/guides/claude-code) |
| **Reference** | [Agent files](https://goatboard.mintlify.site/reference/agent-files) · [REST API](https://goatboard.mintlify.site/reference/rest-api) · [MCP tools](https://goatboard.mintlify.site/reference/mcp-tools) · [Events](https://goatboard.mintlify.site/reference/events) · [Configuration](https://goatboard.mintlify.site/reference/configuration) |

The docs live in [`docs/`](docs) and are published at [goatboard.mintlify.site](https://goatboard.mintlify.site) by
[Mintlify](https://mintlify.com) on every merge to `main`. Preview them locally with `cd docs && npx mint dev`.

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
