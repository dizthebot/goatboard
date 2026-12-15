#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { TOKEN_FILE } from "./auth.ts";

/**
 * Task titles, descriptions and comments may come from agents: printed as they are, an escape sequence in one could
 * rewrite the terminal's screen or clipboard. Every line the CLI prints shows control characters as \x.. instead
 * (line breaks and tabs stay). The audit log is JSON, which escapes them already.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this shows
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const terminalSafe = (s: string) => s.replace(CONTROL, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
const print = console.log;
console.log = (...args: unknown[]) => print(...args.map((a) => (typeof a === "string" ? terminalSafe(a) : a)));

const BASE = process.env.BOARD_URL ?? "http://localhost:7777";
const AS = process.env.BOARD_AS ?? "human";
/** The board token the server wrote when it first started; BOARD_TOKEN overrides it. */
const TOKEN = process.env.BOARD_TOKEN ?? (existsSync(TOKEN_FILE) ? readFileSync(TOKEN_FILE, "utf8").trim() : "");

async function api(method: string, path: string, body?: unknown, as = AS) {
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: { "content-type": "application/json", "x-actor": as, authorization: `Bearer ${TOKEN}` },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    die(`cannot reach ${BASE} — is the server running? (npm run dev)`);
  }
  if (res.status === 204) return null;
  if (res.status === 401) die(`not signed in: start the server once so it writes ${TOKEN_FILE}, or set BOARD_TOKEN`);
  const data = await res.json();
  if (!res.ok) die(data.error ?? res.statusText);
  return data;
}

function die(msg: string): never {
  console.error(`error: ${msg}`);
  process.exit(1);
}

const pad = (s: unknown, n: number) =>
  String(s ?? "")
    .padEnd(n)
    .slice(0, n);
function table(tasks: any[]) {
  if (!tasks.length) return console.log("(no tasks)");
  console.log(`${pad("ID", 5)}${pad("TYPE", 9)}${pad("STATUS", 13)}${pad("P", 3)}${pad("ASSIGNEE", 12)}${pad("CLAIMED", 12)}TITLE`);
  for (const t of tasks)
    console.log(
      `${pad(t.id, 5)}${pad(t.type, 9)}${pad(t.status, 13)}${pad(t.priority, 3)}${pad(t.assignee ?? "-", 12)}${pad(t.claimed_by ?? "-", 12)}${t.title}`,
    );
}

const HELP = `board — agent task board CLI

  board add <title> [-d desc] [-a assignee] [-p priority] [-t type] [--parent id] [--dep id]... [--status s]
  board ls [--status todo,in_progress] [-t bug,epic] [-a assignee]
  board show <id>
  board mv <id> <status> [-m note]        statuses: backlog todo in_progress review blocked done
  board edit <id> [--title t] [-d desc] [-a assignee] [-p priority] [-t type]   types: task feature bug epic
  board comment <id> <text>
  board claim [id] [--role r]             (as BOARD_AS / --as)
  board rm <id>
  board agents
  board inbox <agent>
  board url                               the link that signs a browser in to the board

  security findings (see docs: Security findings):
  board import <report> [--workdir dir] [--format f] [--todo] [--min-severity s] [--limit n]
                                          a scanner's report as tasks. formats: sarif trufflehog ocsf nuclei
                                          (detected when left out); --workdir defaults to the current folder
  board findings [--state open,fixed,dismissed] [--severity critical,high]
  board dismiss <id> -m <reason>          a false positive or an accepted risk; later scans leave it alone
  board restore <id>                      undo a dismissal
  board metrics                           open findings by severity, time to fix, overdue ones
  board audit [--since date] [--until date] [--no-tools] > audit.jsonl
                                          the audit log as JSON lines: every board event and agent tool call

global: --as <name> (default $BOARD_AS or "human"), $BOARD_URL (default ${BASE})`;

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    desc: { type: "string", short: "d" },
    assignee: { type: "string", short: "a" },
    priority: { type: "string", short: "p" },
    parent: { type: "string" },
    dep: { type: "string", multiple: true },
    status: { type: "string" },
    type: { type: "string", short: "t" },
    title: { type: "string" },
    message: { type: "string", short: "m" },
    role: { type: "string" },
    as: { type: "string" },
    workdir: { type: "string" },
    format: { type: "string" },
    todo: { type: "boolean" },
    "min-severity": { type: "string" },
    limit: { type: "string" },
    state: { type: "string" },
    severity: { type: "string" },
    since: { type: "string" },
    until: { type: "string" },
    "no-tools": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});
const as = o.as ?? AS;
const [cmd, ...args] = positionals;
const num = (s?: string) => (s == null ? undefined : Number(s));

switch (cmd) {
  case "add": {
    if (!args.length) die("title required");
    const t = await api(
      "POST",
      "/api/tasks",
      {
        title: args.join(" "),
        description: o.desc,
        assignee: o.assignee,
        priority: num(o.priority),
        parent_id: num(o.parent),
        depends_on: o.dep?.map(Number),
        status: o.status,
        type: o.type,
      },
      as,
    );
    console.log(`created #${t.id} [${t.status}]${t.type !== "task" ? ` (${t.type})` : ""} ${t.title}`);
    break;
  }
  case "ls":
  case undefined: {
    if (o.help) break;
    const q = new URLSearchParams();
    if (o.status) q.set("status", o.status);
    if (o.type) q.set("type", o.type);
    if (o.assignee) q.set("assignee", o.assignee);
    table(await api("GET", `/api/tasks?${q}`));
    break;
  }
  case "show": {
    const t = await api("GET", `/api/tasks/${args[0]}`);
    console.log(`#${t.id} ${t.title}`);
    console.log(`type: ${t.type}   status: ${t.status}   priority: ${t.priority}   assignee: ${t.assignee ?? "-"}   claimed: ${t.claimed_by ?? "-"}`);
    if (t.parent_id) console.log(`parent: #${t.parent_id}`);
    if (t.depends_on.length) console.log(`depends on: ${t.depends_on.map((d: number) => `#${d}`).join(", ")}`);
    if (t.subtasks.length) console.log(`subtasks: ${t.subtasks.map((s: any) => `#${s.id}(${s.status})`).join(", ")}`);
    if (t.description) console.log(`\n${t.description}`);
    if (t.messages.length) {
      console.log("\n--- thread ---");
      for (const m of t.messages) {
        const when = new Date(m.created_at).toLocaleTimeString();
        console.log(`[${when}] ${m.author}${m.kind !== "comment" ? ` (${m.kind})` : ""}: ${m.body}`);
      }
    }
    break;
  }
  case "mv": {
    const t = await api("PATCH", `/api/tasks/${args[0]}`, { status: args[1], note: o.message }, as);
    console.log(`#${t.id} → ${t.status}`);
    break;
  }
  case "edit": {
    const patch: Record<string, unknown> = {};
    if (o.title) patch.title = o.title;
    if (o.desc) patch.description = o.desc;
    if (o.assignee) patch.assignee = o.assignee === "-" ? null : o.assignee;
    if (o.priority) patch.priority = Number(o.priority);
    if (o.type) patch.type = o.type;
    const t = await api("PATCH", `/api/tasks/${args[0]}`, patch, as);
    console.log(`updated #${t.id}`);
    break;
  }
  case "comment": {
    await api("POST", `/api/tasks/${args[0]}/messages`, { body: args.slice(1).join(" ") }, as);
    console.log("ok");
    break;
  }
  case "claim": {
    const { task } = await api("POST", "/api/claim", { taskId: num(args[0]), role: o.role }, as);
    console.log(task ? `${as} claimed #${task.id} ${task.title}` : "nothing to claim");
    break;
  }
  case "rm": {
    await api("DELETE", `/api/tasks/${args[0]}`, undefined, as);
    console.log(`deleted #${args[0]}`);
    break;
  }
  case "agents": {
    const agents = await api("GET", "/api/agents");
    for (const a of agents)
      console.log(
        `${pad(a.name, 14)}${pad(a.status, 10)}${pad(a.current_task ? `#${a.current_task}` : "-", 6)}${new Date(a.last_seen).toLocaleTimeString()}`,
      );
    if (!agents.length) console.log("(no agents yet)");
    break;
  }
  case "inbox": {
    for (const m of await api("GET", `/api/inbox/${args[0] ?? as}`)) console.log(`#${m.task_id} ${m.author}: ${m.body}`);
    break;
  }
  case "import": {
    if (!args[0]) die("which report? board import <file> (use - for standard input)");
    const report = args[0] === "-" ? readFileSync(0, "utf8") : existsSync(args[0]) ? readFileSync(args[0], "utf8") : die(`no such file: ${args[0]}`);
    const r = await api(
      "POST",
      "/api/findings/import",
      {
        report,
        format: o.format,
        workdir: o.workdir === "-" ? null : resolve(o.workdir ?? "."),
        status: o.todo ? "todo" : "backlog",
        min_severity: o["min-severity"],
        limit: num(o.limit),
      },
      as,
    );
    console.log(`${r.format}: ${r.total} finding${r.total === 1 ? "" : "s"} in the report`);
    if (r.created.length)
      console.log(
        `  new tasks: ${r.created.map((n: number) => `#${n}`).join(" ")}${o.todo ? "" : " (in backlog: move them to todo for the agents)"}`,
      );
    if (r.reopened.length) console.log(`  reopened (done, but still reported): ${r.reopened.map((n: number) => `#${n}`).join(" ")}`);
    if (r.updated) console.log(`  already on the board: ${r.updated}`);
    if (r.dismissed) console.log(`  dismissed earlier, left alone: ${r.dismissed}`);
    if (r.below_threshold) console.log(`  below --min-severity: ${r.below_threshold}`);
    if (r.over_limit) console.log(`  over --limit, not imported yet: ${r.over_limit}`);
    if (r.muted) console.log(`  muted in the scanner (no task): ${r.muted}`);
    break;
  }
  case "findings": {
    const q = new URLSearchParams();
    if (o.state) q.set("state", o.state);
    if (o.severity) q.set("severity", o.severity);
    const rows = await api("GET", `/api/findings?${q}`);
    if (!rows.length) console.log("(no findings)");
    for (const f of rows)
      console.log(`${pad(`#${f.task_id}`, 6)}${pad(f.severity, 9)}${pad(f.state, 10)}${pad(f.kind, 11)}${pad(f.tool, 12)}${f.title}`);
    break;
  }
  case "dismiss": {
    if (!o.message) die("say why: board dismiss <id> -m <reason>");
    await api("POST", `/api/tasks/${args[0]}/dismiss`, { reason: o.message }, as);
    console.log(`#${args[0]} dismissed`);
    break;
  }
  case "restore": {
    await api("DELETE", `/api/tasks/${args[0]}/dismiss`, undefined, as);
    console.log(`#${args[0]} restored to backlog`);
    break;
  }
  case "metrics": {
    const m = await api("GET", "/api/findings/metrics");
    const sev = ["critical", "high", "medium", "low", "info"];
    console.log(`open: ${m.open_total} (${sev.map((s) => `${s} ${m.open[s]}`).join(", ")})`);
    console.log(`fixed: ${m.fixed} · verified by a rescan: ${m.verified} · dismissed: ${m.dismissed}`);
    console.log(`mean days to fix: ${m.mean_days_to_fix ?? "-"} (${sev.map((s) => `${s} ${m.mean_days_to_fix_by_severity[s] ?? "-"}`).join(", ")})`);
    console.log(`last 30 days: ${m.last_30_days.found} found, ${m.last_30_days.fixed} fixed`);
    if (m.oldest_open)
      console.log(`oldest open: #${m.oldest_open.task_id} (${m.oldest_open.severity}, ${m.oldest_open.days_open} days) ${m.oldest_open.title}`);
    console.log(`overdue: ${m.overdue.length}`);
    for (const f of m.overdue) console.log(`  #${f.task_id} ${f.severity}, ${f.days_open} days: ${f.title}`);
    break;
  }
  case "audit": {
    const q = new URLSearchParams();
    if (o.since) q.set("since", o.since);
    if (o.until) q.set("until", o.until);
    if (o["no-tools"]) q.set("tools", "false");
    const res = await fetch(`${BASE}/api/audit?${q}`, { headers: { authorization: `Bearer ${TOKEN}` } }).catch(() =>
      die(`cannot reach ${BASE} — is the server running?`),
    );
    if (!res.ok) die((await res.json().catch(() => ({}))).error ?? res.statusText);
    process.stdout.write(await res.text());
    break;
  }
  case "url": {
    if (!TOKEN) die(`no board token yet: start the server once so it writes ${TOKEN_FILE}`);
    console.log(`${BASE}/?token=${TOKEN}`);
    break;
  }
  default:
    console.log(HELP);
}
if (o.help) console.log(HELP);
