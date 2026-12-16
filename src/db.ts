import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";

export const STATUSES = ["backlog", "todo", "in_progress", "review", "blocked", "done"] as const;
export type Status = (typeof STATUSES)[number];

/** What kind of work a task is. An epic groups subtasks; a bug gets bug-specific instructions. */
export const TASK_TYPES = ["task", "feature", "bug", "epic"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export type MergeState = "requested" | "approved" | "merged";

export interface Task {
  id: number;
  title: string;
  description: string;
  status: Status;
  type: TaskType;
  assignee: string | null;
  parent_id: number | null;
  priority: number;
  workdir: string | null;
  claimed_by: string | null;
  lease_until: number | null;
  created_by: string;
  attempts: number;
  handled_id: number;
  /** the pull request the board opened for this tree's branch (set on the top task only) */
  pr_url: string | null;
  /** a merge of the tree's pull request: asked for (waiting for the person), approved (waiting for checks), or done */
  merge_state: MergeState | null;
  merge_by: string | null;
  /** the commit that was reviewed: the only one the board will merge */
  merge_sha: string | null;
  merge_at: number | null;
  /** security gate: JSON list of the sensitive files the branch changes, and who gave each key */
  sensitive: string | null;
  approved_by: string | null;
  sec_approved_by: string | null;
  /** the branch commit the gate's keys were given for */
  gate_sha?: string | null;
  /** the branch commit a reviewer claimed for review: done or merge only while the branch still points there */
  review_sha?: string | null;
  created_at: number;
  updated_at: number;
  /** set by listTasks when the task tracks a security finding */
  finding_severity?: string | null;
  finding_kind?: string | null;
  finding_dismissed?: number | null;
}

/** A task created from a scanner's finding: what the board keeps about the finding itself. */
export interface Finding {
  id: number;
  task_id: number;
  fingerprint: string;
  tool: string;
  kind: string;
  rule: string;
  severity: string;
  cwe: string | null;
  location: string;
  dismissed_reason: string | null;
  dismissed_by: string | null;
  first_seen: number;
  last_seen: number;
  seen_count: number;
  workdir: string | null;
  closed_at: number | null;
  verified_at: number | null;
  gone_at: number | null;
  scope: string | null;
}

export interface Run {
  id: number;
  task_id: number;
  agent: string;
  kind: "work" | "review" | "mention";
  status: "running" | "done" | "failed" | "killed" | "timeout";
  pid: number | null;
  workdir: string | null;
  log_path: string | null;
  session_id: string | null;
  cost_usd: number | null;
  /** the engine it ran on (claude, codex, gemini, opencode); null for runs from before it was recorded */
  engine: string | null;
  /** tokens in (prompt, cached included) and out (answers, reasoning included), as the engine reported them */
  tokens_in: number | null;
  tokens_out: number | null;
  exit_code: number | null;
  summary: string | null;
  started_at: number;
  ended_at: number | null;
}

export interface Message {
  id: number;
  task_id: number;
  author: string;
  kind: "comment" | "status" | "system";
  body: string;
  created_at: number;
}

export interface BoardEvent {
  id: number;
  type: string;
  task_id: number | null;
  actor: string;
  payload: unknown;
  created_at: number;
}

const LEASE_MS = 10 * 60 * 1000;

export const bus = new EventEmitter();
bus.setMaxListeners(0);

const db = new DatabaseSync(process.env.BOARD_DB ?? "board.db");
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'todo'
      CHECK (status IN ('backlog','todo','in_progress','review','blocked','done')),
    type TEXT NOT NULL DEFAULT 'task' CHECK (type IN ('task','feature','bug','epic')),
    handled_id INTEGER NOT NULL DEFAULT 0,
    assignee TEXT,
    parent_id INTEGER REFERENCES tasks(id),
    priority INTEGER NOT NULL DEFAULT 0,
    workdir TEXT,
    claimed_by TEXT,
    lease_until INTEGER,
    created_by TEXT NOT NULL DEFAULT 'human',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS task_deps (
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    depends_on INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    PRIMARY KEY (task_id, depends_on)
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    author TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'comment',
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agents (
    name TEXT PRIMARY KEY,
    role TEXT,
    status TEXT NOT NULL DEFAULT 'idle',
    current_task INTEGER,
    last_seen INTEGER
  );
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    type TEXT NOT NULL,
    task_id INTEGER,
    actor TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    agent TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'work',
    status TEXT NOT NULL DEFAULT 'running',
    pid INTEGER,
    workdir TEXT,
    log_path TEXT,
    session_id TEXT,
    cost_usd REAL,
    exit_code INTEGER,
    summary TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS wakeups (
    id INTEGER PRIMARY KEY,
    agent TEXT NOT NULL,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  -- a security finding imported from a scanner, tracked by the task created for it (see findings.ts)
  CREATE TABLE IF NOT EXISTS findings (
    id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL UNIQUE,
    tool TEXT NOT NULL,
    kind TEXT NOT NULL,
    rule TEXT NOT NULL,
    severity TEXT NOT NULL,
    cwe TEXT,
    location TEXT NOT NULL,
    dismissed_reason TEXT,
    dismissed_by TEXT,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    seen_count INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
  CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id);
  CREATE INDEX IF NOT EXISTS idx_messages_task ON messages(task_id);
`);

const cols = (db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[]).map((c) => c.name);
if (!cols.includes("attempts")) db.exec("ALTER TABLE tasks ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
if (!cols.includes("type")) db.exec("ALTER TABLE tasks ADD COLUMN type TEXT NOT NULL DEFAULT 'task' CHECK (type IN ('task','feature','bug','epic'))");
// the last message id the person running the board has marked as handled in this task
if (!cols.includes("handled_id")) db.exec("ALTER TABLE tasks ADD COLUMN handled_id INTEGER NOT NULL DEFAULT 0");
if (!cols.includes("pr_url")) db.exec("ALTER TABLE tasks ADD COLUMN pr_url TEXT");
for (const c of ["merge_state TEXT", "merge_by TEXT", "merge_sha TEXT", "merge_at INTEGER"])
  if (!cols.includes(c.split(" ")[0])) db.exec(`ALTER TABLE tasks ADD COLUMN ${c}`);
// the security gate (gate.ts): the sensitive files a branch changes, and the two keys
// gate_sha: the commit the keys were given for; review_sha: the commit a reviewer claimed for review
for (const c of ["sensitive TEXT", "approved_by TEXT", "sec_approved_by TEXT", "gate_sha TEXT", "review_sha TEXT"])
  if (!cols.includes(c.split(" ")[0])) db.exec(`ALTER TABLE tasks ADD COLUMN ${c}`);
// what each run used, for the daily token limits (runner.ts)
const rcols = (db.prepare("PRAGMA table_info(runs)").all() as { name: string }[]).map((c) => c.name);
for (const c of ["engine TEXT", "tokens_in INTEGER", "tokens_out INTEGER"])
  if (!rcols.includes(c.split(" ")[0])) db.exec(`ALTER TABLE runs ADD COLUMN ${c}`);
const fcols = (db.prepare("PRAGMA table_info(findings)").all() as { name: string }[]).map((c) => c.name);
// where it was found, when its task was done, when a later scan no longer reported it (verified), when it went missing,
// and what part of a tool's view it belongs to, such as a cloud account (see Parsed.scope in findings.ts)
for (const c of ["workdir TEXT", "closed_at INTEGER", "verified_at INTEGER", "gone_at INTEGER", "scope TEXT"])
  if (!fcols.includes(c.split(" ")[0])) db.exec(`ALTER TABLE findings ADD COLUMN ${c}`);

function checkType(type: unknown) {
  if (type != null && !TASK_TYPES.includes(type as TaskType)) throw new BoardError(`invalid type: ${type}`);
}

const now = () => Date.now();

/** Live-only event (not stored), e.g. streaming agent output. */
export function emitLive(type: string, payload: unknown) {
  bus.emit("event", { id: 0, type, task_id: null, actor: "system", payload, created_at: now() });
}

export function emit(type: string, actor: string, taskId: number | null, payload: unknown = {}) {
  const created_at = now();
  const r = db
    .prepare("INSERT INTO events (type, task_id, actor, payload, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(type, taskId, actor, JSON.stringify(payload), created_at);
  const ev: BoardEvent = { id: Number(r.lastInsertRowid), type, task_id: taskId, actor, payload, created_at };
  bus.emit("event", ev);
}

function tx<T>(fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export { db, tx };

export class BoardError extends Error {
  code: number;
  constructor(message: string, code = 400) {
    super(message);
    this.code = code;
  }
}

function touchAgent(name: string, patch: { status?: string; current_task?: number | null } = {}) {
  if (name === "human" || name === "system") return;
  db.prepare(
    `INSERT INTO agents (name, status, current_task, last_seen) VALUES (?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET last_seen = excluded.last_seen,
       status = COALESCE(?, agents.status),
       current_task = CASE WHEN ? THEN excluded.current_task ELSE agents.current_task END`,
  ).run(name, patch.status ?? "idle", patch.current_task ?? null, now(), patch.status ?? null, "current_task" in patch ? 1 : 0);
}

// ---------- tasks ----------

export interface NewTask {
  title: string;
  description?: string;
  status?: Status;
  type?: TaskType;
  assignee?: string | null;
  parent_id?: number | null;
  priority?: number;
  workdir?: string | null;
  depends_on?: number[];
}

export function createTask(input: NewTask, actor = "human"): Task {
  if (!input.title?.trim()) throw new BoardError("title is required");
  if (input.status && !STATUSES.includes(input.status)) throw new BoardError(`invalid status: ${input.status}`);
  checkType(input.type);
  const task = tx(() => {
    const t = now();
    const r = db
      .prepare(
        `INSERT INTO tasks (title, description, status, type, assignee, parent_id, priority, workdir, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.title.trim(),
        input.description ?? "",
        input.status ?? "todo",
        input.type ?? "task",
        input.assignee ?? null,
        input.parent_id ?? null,
        input.priority ?? 0,
        input.workdir ?? null,
        actor,
        t,
        t,
      );
    const id = Number(r.lastInsertRowid);
    for (const dep of input.depends_on ?? []) {
      db.prepare("INSERT INTO task_deps (task_id, depends_on) VALUES (?, ?)").run(id, dep);
    }
    return getTaskRow(id)!;
  });
  touchAgent(actor);
  emit("task.created", actor, task.id, task);
  return task;
}

function getTaskRow(id: number): Task | undefined {
  return db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as unknown as Task | undefined;
}

export function listTasks(filter: { status?: string; type?: string; assignee?: string; parent_id?: number } = {}): Task[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (filter.status) {
    const sts = filter.status.split(",");
    where.push(`t.status IN (${sts.map(() => "?").join(",")})`);
    args.push(...sts);
  }
  if (filter.type) {
    const types = filter.type.split(",");
    where.push(`t.type IN (${types.map(() => "?").join(",")})`);
    args.push(...types);
  }
  if (filter.assignee) {
    where.push("t.assignee = ?");
    args.push(filter.assignee);
  }
  if (filter.parent_id != null) {
    where.push("t.parent_id = ?");
    args.push(filter.parent_id);
  }
  const sql = `SELECT t.*, f.severity AS finding_severity, f.kind AS finding_kind, (f.dismissed_reason IS NOT NULL) AS finding_dismissed
    FROM tasks t LEFT JOIN findings f ON f.task_id = t.id
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY t.priority DESC, t.id ASC`;
  return db.prepare(sql).all(...args) as unknown as Task[];
}

export function getTask(id: number) {
  const task = getTaskRow(id);
  if (!task) throw new BoardError(`task ${id} not found`, 404);
  const messages = db.prepare("SELECT * FROM messages WHERE task_id = ? ORDER BY id").all(id) as unknown as Message[];
  const depends_on = (db.prepare("SELECT depends_on FROM task_deps WHERE task_id = ?").all(id) as { depends_on: number }[]).map((r) => r.depends_on);
  const subtasks = listTasks({ parent_id: id });
  const finding = (db.prepare("SELECT * FROM findings WHERE task_id = ?").get(id) as unknown as Finding | undefined) ?? null;
  return { ...task, depends_on, subtasks, messages, finding };
}

export interface TaskPatch {
  title?: string;
  description?: string;
  status?: Status;
  type?: TaskType;
  assignee?: string | null;
  priority?: number;
  workdir?: string | null;
}

export function updateTask(id: number, patch: TaskPatch, actor = "human", note?: string): Task {
  if (patch.status && !STATUSES.includes(patch.status)) throw new BoardError(`invalid status: ${patch.status}`);
  if ("type" in patch && patch.type == null) throw new BoardError("type cannot be empty");
  checkType(patch.type);
  const before = getTaskRow(id);
  if (!before) throw new BoardError(`task ${id} not found`, 404);
  const fields = (["title", "description", "status", "type", "assignee", "priority", "workdir"] as const).filter((k) => k in patch);
  if (!fields.length && !note) return before;
  const task = tx(() => {
    if (fields.length) {
      const sets = fields.map((f) => `${f} = ?`);
      const vals = fields.map((f) => (patch[f] ?? null) as string | number | null);
      // leaving in_progress releases the claim
      const releasing = patch.status && patch.status !== "in_progress";
      db.prepare(`UPDATE tasks SET ${sets.join(", ")}, updated_at = ?${releasing ? ", claimed_by = NULL, lease_until = NULL" : ""} WHERE id = ?`).run(
        ...vals,
        now(),
        id,
      );
      // moving the task out of review calls off a merge that was asked for, and the gate's keys: new work, new review
      if (patch.status && patch.status !== "review") {
        db.prepare(`UPDATE tasks SET merge_state = NULL WHERE id = ? AND ${PENDING_MERGE}`).run(id);
        if (patch.status !== "done") db.prepare("UPDATE tasks SET approved_by = NULL, sec_approved_by = NULL, gate_sha = NULL WHERE id = ?").run(id);
        db.prepare("UPDATE tasks SET review_sha = NULL WHERE id = ?").run(id);
      }
    }
    if (patch.type && patch.type !== before.type) {
      db.prepare("INSERT INTO messages (task_id, author, kind, body, created_at) VALUES (?, ?, 'status', ?, ?)").run(
        id,
        actor,
        `type: ${before.type} → ${patch.type}`,
        now(),
      );
    }
    if (patch.status && patch.status !== before.status) {
      const body = `${before.status} → ${patch.status}${note ? `: ${note}` : ""}`;
      db.prepare("INSERT INTO messages (task_id, author, kind, body, created_at) VALUES (?, ?, 'status', ?, ?)").run(id, actor, body, now());
    } else if (note) {
      db.prepare("INSERT INTO messages (task_id, author, kind, body, created_at) VALUES (?, ?, 'comment', ?, ?)").run(id, actor, note, now());
    }
    return getTaskRow(id)!;
  });
  if (patch.status && patch.status !== "in_progress" && before.claimed_by) {
    touchAgent(before.claimed_by, { status: "idle", current_task: null });
  } else {
    touchAgent(actor);
  }
  emit("task.updated", actor, id, { before, after: task });
  if (patch.status === "done" && before.status !== "done" && task.parent_id) maybeCompleteParent(task.parent_id);
  return task;
}

/** Records the pull request the board opened for a tree's branch. */
export function setPrUrl(id: number, url: string | null) {
  db.prepare("UPDATE tasks SET pr_url = ?, updated_at = ? WHERE id = ?").run(url, now(), id);
  emit("task.pr", "system", id, { pr_url: url });
}

const PENDING_MERGE = "COALESCE(merge_state, '') IN ('requested', 'approved')";

/**
 * Records a merge request on a top-level task, or clears it (null). Asking releases the claim: the task waits in
 * review, where nobody can claim it until the merge is done or called off.
 */
export function setMerge(id: number, m: { state: MergeState; by?: string; sha?: string } | null, actor = "system") {
  if (m && m.state !== "merged")
    db.prepare(
      "UPDATE tasks SET merge_state = ?, merge_by = ?, merge_sha = ?, merge_at = ?, claimed_by = NULL, lease_until = NULL, updated_at = ? WHERE id = ?",
    ).run(m.state, m.by ?? null, m.sha ?? null, now(), now(), id);
  else db.prepare("UPDATE tasks SET merge_state = ?, updated_at = ? WHERE id = ?").run(m?.state ?? null, now(), id);
  emit("task.merge", actor, id, { merge_state: m?.state ?? null });
}

/** Top-level tasks whose merge the person (or the auto mode) has approved. */
export const approvedMerges = () => db.prepare("SELECT * FROM tasks WHERE merge_state = 'approved' ORDER BY merge_at").all() as unknown as Task[];

/** Whether an agent has done work runs on any of these tasks: who built something does not merge it. */
export function workedOn(agent: string, taskIds: number[]) {
  if (!taskIds.length) return false;
  const row = db
    .prepare(`SELECT 1 FROM runs WHERE agent = ? AND kind = 'work' AND task_id IN (${taskIds.map(() => "?").join(",")}) LIMIT 1`)
    .get(agent, ...taskIds);
  return !!row;
}

/** When every subtask is done, a parent waiting on them moves to review. */
function maybeCompleteParent(parentId: number) {
  const parent = getTaskRow(parentId);
  if (!parent || parent.status === "done" || parent.status === "review" || parent.status === "in_progress") return;
  const open = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE parent_id = ? AND status != 'done'").get(parentId) as { n: number };
  if (open.n === 0) updateTask(parentId, { status: "review" }, "system", "all subtasks done");
}

/** Deletes a task and all its subtasks (recursively). */
export function deleteTask(id: number, actor = "human") {
  if (!getTaskRow(id)) throw new BoardError(`task ${id} not found`, 404);
  const ids = (
    db
      .prepare(
        `WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT t.id FROM tasks t JOIN tree ON t.parent_id = tree.id)
         SELECT id FROM tree`,
      )
      .all(id) as { id: number }[]
  ).map((r) => r.id);
  tx(() => {
    for (const tid of ids.reverse()) db.prepare("DELETE FROM tasks WHERE id = ?").run(tid);
  });
  for (const tid of ids) emit("task.deleted", actor, tid);
}

/** All ids in the subtree of a task (itself included). */
export function subtreeIds(id: number): number[] {
  return (
    db
      .prepare(`WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT t.id FROM tasks t JOIN tree ON t.parent_id = tree.id) SELECT id FROM tree`)
      .all(id) as { id: number }[]
  ).map((r) => r.id);
}

// ---------- claiming ----------

const READY_SQL = `
  t.status = ? AND t.claimed_by IS NULL
  AND COALESCE(t.merge_state, '') NOT IN ('requested', 'approved')
  AND NOT EXISTS (
    SELECT 1 FROM task_deps d JOIN tasks dt ON dt.id = d.depends_on
    WHERE d.task_id = t.id AND dt.status != 'done'
  )`;

export interface ClaimOpts {
  taskId?: number;
  /** role of the agent: tasks assigned to the role are claimable too */
  role?: string;
  /** 'todo' → moves to in_progress; 'review' → stays in review, just claimed */
  from?: "todo" | "review";
  /** also claim tasks with no assignee (default true for manual claims) */
  unassigned?: boolean;
  /**
   * Security findings (tasks made from a scanner's report): "only" takes nothing else on its own, "skip" leaves them
   * to agents that take only those. A task assigned to the agent by name or role is claimable either way.
   */
  findings?: "only" | "skip";
  /** a security reviewer (gate.ts): it also takes gated tasks waiting for the security key */
  security_reviewer?: boolean;
}

/** Atomically claim a specific task, or the best ready one for this agent. */
export function claimTask(agent: string, opts: ClaimOpts = {}): Task | null {
  if (!agent) throw new BoardError("agent is required");
  const from = opts.from ?? "todo";
  const to = from === "todo" ? "in_progress" : "review";
  const unassigned = opts.unassigned ?? true;
  const isFinding = "EXISTS (SELECT 1 FROM findings f WHERE f.task_id = t.id)";
  const scope = opts.findings === "only" ? isFinding : opts.findings === "skip" ? `NOT ${isFinding}` : "1";
  // a gated task approved by a reviewer waits for the security key: only security reviewers take it then
  const waitingSecurity = "(t.sensitive IS NOT NULL AND t.approved_by IS NOT NULL AND t.sec_approved_by IS NULL)";
  const review = opts.security_reviewer
    ? `(${scope} OR ${waitingSecurity})`
    : `(${scope} AND NOT (t.sensitive IS NOT NULL AND t.approved_by IS NOT NULL))`;
  // reviews are picked regardless of who did the work
  const who = from === "review" ? review : `(t.assignee IN (?, ?)${unassigned ? ` OR (t.assignee IS NULL AND ${scope})` : ""})`;
  // an epic with subtasks is a container: its subtasks are the work, so nobody claims it from To do
  const notContainer = from === "todo" ? " AND NOT (t.type = 'epic' AND EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = t.id))" : "";
  const whoArgs = from === "review" ? [] : [agent, opts.role ?? agent];
  const task = tx(() => {
    const leaseUntil = now() + LEASE_MS;
    let row: Task | undefined;
    if (opts.taskId != null) {
      row = db
        .prepare(
          `UPDATE tasks AS t SET status = ?, claimed_by = ?, lease_until = ?, updated_at = ?
           WHERE t.id = ? AND ${READY_SQL}${notContainer} AND ${from === "review" ? "1" : "(t.assignee IS NULL OR t.assignee IN (?, ?))"}
           RETURNING *`,
        )
        .get(to, agent, leaseUntil, now(), opts.taskId, from, ...whoArgs) as unknown as Task | undefined;
      if (!row) {
        const t = getTaskRow(opts.taskId);
        if (!t) throw new BoardError(`task ${opts.taskId} not found`, 404);
        throw new BoardError(
          `task ${opts.taskId} is not claimable (status=${t.status}, assignee=${t.assignee ?? "-"}, claimed_by=${t.claimed_by ?? "-"}, or has unfinished deps${t.type === "epic" ? ", or is an epic with subtasks" : ""})`,
          409,
        );
      }
    } else {
      row = db
        .prepare(
          `UPDATE tasks SET status = ?, claimed_by = ?, lease_until = ?, updated_at = ?
           WHERE id = (
             SELECT t.id FROM tasks t
             WHERE ${READY_SQL}${notContainer} AND ${who}
             ORDER BY (t.assignee IS NOT NULL) DESC, t.priority DESC, t.id ASC LIMIT 1
           )
           RETURNING *`,
        )
        .get(to, agent, leaseUntil, now(), from, ...whoArgs) as unknown as Task | undefined;
    }
    if (row) {
      db.prepare("INSERT INTO messages (task_id, author, kind, body, created_at) VALUES (?, ?, 'status', ?, ?)").run(
        row.id,
        agent,
        from === "todo" ? `todo → in_progress (claimed by ${agent})` : `review claimed by ${agent}`,
        now(),
      );
    }
    return row ?? null;
  });
  if (task) {
    touchAgent(agent, { status: "working", current_task: task.id });
    emit("task.claimed", agent, task.id, task);
  } else {
    touchAgent(agent);
  }
  return task;
}

/** Give up a claim without finishing: back to the status it was claimed from. */
/** Gives a claimed task back. `note` goes in its thread; null says nothing (a wait that was already announced). */
export function releaseTask(taskId: number, agent: string, note: string | null, opts: { countAttempt?: boolean; maxAttempts?: number } = {}) {
  const t = getTaskRow(taskId);
  if (!t || t.claimed_by !== agent) return;
  const attempts = t.attempts + (opts.countAttempt ? 1 : 0);
  const giveUp = opts.maxAttempts != null && attempts >= opts.maxAttempts;
  const back: Status = giveUp ? "blocked" : t.status === "in_progress" ? "todo" : t.status;
  tx(() => {
    db.prepare("UPDATE tasks SET status = ?, claimed_by = NULL, lease_until = NULL, attempts = ?, updated_at = ? WHERE id = ?").run(
      back,
      attempts,
      now(),
      taskId,
    );
    if (note !== null)
      db.prepare("INSERT INTO messages (task_id, author, kind, body, created_at) VALUES (?, 'system', 'system', ?, ?)").run(
        taskId,
        `${note} → ${back}${giveUp ? ` (gave up after ${attempts} attempts)` : ""}`,
        now(),
      );
  });
  touchAgent(agent, { status: "idle", current_task: null });
  emit("task.released", "system", taskId, { agent, status: back, gave_up: giveUp });
}

export function setAgentStatus(name: string, status: string, current_task: number | null) {
  touchAgent(name, { status, current_task });
  emit("agent.updated", name, current_task, { status });
}

export function heartbeat(taskId: number, agent: string): Task {
  const row = db
    .prepare("UPDATE tasks SET lease_until = ? WHERE id = ? AND claimed_by = ? RETURNING *")
    .get(now() + LEASE_MS, taskId, agent) as unknown as Task | undefined;
  if (!row) throw new BoardError(`task ${taskId} is not claimed by ${agent}`, 409);
  touchAgent(agent, { status: "working", current_task: taskId });
  return row;
}

/** Return tasks with an expired lease to 'todo'. */
export function reapExpiredLeases(): number {
  const rows = db
    .prepare(
      `UPDATE tasks SET status = CASE WHEN status = 'in_progress' THEN 'todo' ELSE status END,
         claimed_by = NULL, lease_until = NULL, updated_at = ?
       WHERE claimed_by IS NOT NULL AND lease_until IS NOT NULL AND lease_until < ?
       RETURNING id`,
    )
    .all(now(), now()) as { id: number }[];
  for (const r of rows) {
    db.prepare("INSERT INTO messages (task_id, author, kind, body, created_at) VALUES (?, 'system', 'system', ?, ?)").run(
      r.id,
      "lease expired → claim released",
      now(),
    );
    emit("task.lease_expired", "system", r.id);
  }
  return rows.length;
}

// ---------- messages ----------

export function addMessage(taskId: number, author: string, body: string): Message {
  if (!body?.trim()) throw new BoardError("body is required");
  if (!getTaskRow(taskId)) throw new BoardError(`task ${taskId} not found`, 404);
  const r = db
    .prepare("INSERT INTO messages (task_id, author, kind, body, created_at) VALUES (?, ?, 'comment', ?, ?) RETURNING *")
    .get(taskId, author, body.trim(), now()) as unknown as Message;
  db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(now(), taskId);
  touchAgent(author);
  const mentions = [...new Set([...body.matchAll(/@([\w-]+)/g)].map((m) => m[1]))].filter((m) => m !== author);
  for (const agent of mentions) {
    db.prepare("INSERT INTO wakeups (agent, task_id, message_id, created_at) VALUES (?, ?, ?, ?)").run(agent, taskId, r.id, now());
  }
  emit("message.created", author, taskId, { ...r, mentions });
  return r;
}

export function nextWakeup(agent: string) {
  return db.prepare("SELECT * FROM wakeups WHERE agent = ? AND status = 'pending' ORDER BY id LIMIT 1").get(agent) as
    | { id: number; agent: string; task_id: number; message_id: number }
    | undefined;
}

/** Mark every pending wakeup of this agent on this task as handled (one run answers them all). */
export function consumeWakeups(agent: string, taskId: number) {
  db.prepare("UPDATE wakeups SET status = 'done' WHERE agent = ? AND task_id = ? AND status = 'pending'").run(agent, taskId);
}

export function getMessage(id: number) {
  return db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as unknown as Message | undefined;
}

/** Messages that mention an agent, newest first. */
export function inbox(agent: string, sinceId = 0, limit = 50) {
  return db
    .prepare(
      `SELECT m.*, t.title AS task_title, t.status AS task_status FROM messages m JOIN tasks t ON t.id = m.task_id
       WHERE m.id > ? AND m.author != ? AND (' ' || m.body || ' ') LIKE ?
       ORDER BY m.id DESC LIMIT ?`,
    )
    .all(sinceId, agent, `%@${agent}%`, limit);
}

const MENTIONS_HUMAN = "(' ' || m.body || ' ') LIKE '%@human%'";

/**
 * What needs the person running the board: for each task that is not done, its latest mention of @human, unless
 * the person has written in that task since, or marked it as handled.
 */
export function needsYou() {
  return db
    .prepare(
      `SELECT m.*, t.title AS task_title, t.status AS task_status, t.merge_state AS task_merge_state,
         (t.sensitive IS NOT NULL AND t.sec_approved_by IS NULL AND t.status = 'review') AS task_needs_security FROM messages m JOIN tasks t ON t.id = m.task_id
       WHERE m.author != 'human' AND ${MENTIONS_HUMAN} AND t.status != 'done'
         AND m.id > t.handled_id
         AND m.id > COALESCE((SELECT MAX(h.id) FROM messages h WHERE h.task_id = t.id AND h.author = 'human'), 0)
         AND m.id = (SELECT MAX(m2.id) FROM messages m2 WHERE m2.task_id = t.id AND m2.author != 'human'
                       AND (' ' || m2.body || ' ') LIKE '%@human%')
       ORDER BY m.id DESC`,
    )
    .all();
}

/** Clear a task from Needs you until someone mentions @human in it again. */
export function markHandled(taskId: number, actor = "human") {
  if (!getTaskRow(taskId)) throw new BoardError(`task ${taskId} not found`, 404);
  db.prepare("UPDATE tasks SET handled_id = (SELECT COALESCE(MAX(id), 0) FROM messages WHERE task_id = ?) WHERE id = ?").run(taskId, taskId);
  emit("task.handled", actor, taskId);
}

// ---------- agents & events ----------

export function listAgents() {
  return db.prepare("SELECT * FROM agents ORDER BY name").all();
}

export function listEvents(sinceId = 0, limit = 200): BoardEvent[] {
  return (db.prepare("SELECT * FROM events WHERE id > ? ORDER BY id DESC LIMIT ?").all(sinceId, limit) as any[]).map((e) => ({
    ...e,
    payload: JSON.parse(e.payload),
  }));
}

// ---------- runs ----------

export function createRun(r: {
  task_id: number;
  agent: string;
  kind: Run["kind"];
  workdir: string;
  log_path: string;
  session_id: string;
  engine?: string;
}): Run {
  const run = db
    .prepare("INSERT INTO runs (task_id, agent, kind, workdir, log_path, session_id, engine, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *")
    .get(r.task_id, r.agent, r.kind, r.workdir, r.log_path, r.session_id, r.engine ?? null, now()) as unknown as Run;
  emit("run.started", r.agent, r.task_id, run);
  return run;
}

export function updateRun(
  id: number,
  patch: Partial<Pick<Run, "pid" | "status" | "cost_usd" | "exit_code" | "summary" | "session_id" | "tokens_in" | "tokens_out">>,
) {
  const keys = Object.keys(patch) as (keyof typeof patch)[];
  if (!keys.length) return;
  const ending = patch.status && patch.status !== "running";
  db.prepare(`UPDATE runs SET ${keys.map((k) => `${k} = ?`).join(", ")}${ending ? ", ended_at = ?" : ""} WHERE id = ?`).run(
    ...keys.map((k) => (patch[k] ?? null) as string | number | null),
    ...(ending ? [now()] : []),
    id,
  );
  const run = getRun(id);
  if (!run) return;
  if (ending) emit("run.ended", run.agent, run.task_id, run);
  return run;
}

export function getRun(id: number) {
  return db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as unknown as Run | undefined;
}

/** How many runs of one kind an agent started since a time (ms). */
export function countRuns(agent: string, kind: Run["kind"], since: number): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM runs WHERE agent = ? AND kind = ? AND started_at > ?").get(agent, kind, since) as { n: number };
  return row.n;
}

export function listRuns(filter: { task_id?: number; status?: string } = {}) {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (filter.task_id != null) {
    where.push("task_id = ?");
    args.push(filter.task_id);
  }
  if (filter.status) {
    where.push("status = ?");
    args.push(filter.status);
  }
  return db
    .prepare(`SELECT * FROM runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT 200`)
    .all(...args) as unknown as Run[];
}

/** Runs left 'running' by a previous server process. */
export function failOrphanRuns() {
  const rows = db
    .prepare("UPDATE runs SET status = 'failed', summary = 'server restarted', ended_at = ? WHERE status = 'running' RETURNING *")
    .all(now()) as unknown as Run[];
  return rows;
}

const startOfToday = () => {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return start.getTime();
};

export function spentToday(): number {
  const r = db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS s FROM runs WHERE started_at >= ?").get(startOfToday()) as { s: number };
  return r.s;
}

/** Tokens used today per engine, by runs started today (local time), as each engine reported them. */
export function tokensToday(): Record<string, { in: number; out: number }> {
  const rows = db
    .prepare(
      `SELECT engine, COALESCE(SUM(tokens_in), 0) AS i, COALESCE(SUM(tokens_out), 0) AS o FROM runs
       WHERE started_at >= ? AND engine IS NOT NULL AND (tokens_in IS NOT NULL OR tokens_out IS NOT NULL) GROUP BY engine`,
    )
    .all(startOfToday()) as { engine: string; i: number; o: number }[];
  return Object.fromEntries(rows.map((r) => [r.engine, { in: r.i, out: r.o }]));
}

// ---------- settings ----------

export function getSetting<T>(key: string, fallback: T): T {
  const r = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return r ? (JSON.parse(r.value) as T) : fallback;
}

/** Stores a setting. `shown` is what the event (and so the audit log) records, for values with a secret in them. */
export function setSetting(key: string, value: unknown, shown: unknown = value) {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, JSON.stringify(value));
  emit("settings.updated", "human", null, { key, value: shown });
}
