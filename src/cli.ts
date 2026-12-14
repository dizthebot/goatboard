#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { TOKEN_FILE } from "./auth.ts";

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
  case "url": {
    if (!TOKEN) die(`no board token yet: start the server once so it writes ${TOKEN_FILE}`);
    console.log(`${BASE}/?token=${TOKEN}`);
    break;
  }
  default:
    console.log(HELP);
}
if (o.help) console.log(HELP);
