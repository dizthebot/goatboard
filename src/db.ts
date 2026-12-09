import { DatabaseSync } from "node:sqlite";
import { EventEmitter } from "node:events";

export const STATUSES = ["backlog", "todo", "in_progress", "review", "blocked", "done"] as const;
export type Status = (typeof STATUSES)[number];

export interface Task {
  id: number;
  title: string;
  description: string;
  status: Status;
  assignee: string | null;
  parent_id: number | null;
  priority: number;
  workdir: string | null;
  claimed_by: string | null;
  lease_until: number | null;
  created_by: string;
  created_at: number;
  updated_at: number;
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
  CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
  CREATE INDEX IF NOT EXISTS idx_messages_task ON messages(task_id);
`);

const now = () => Date.now();

function emit(type: string, actor: string, taskId: number | null, payload: unknown = {}) {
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

export class BoardError extends Error {
  code: number;
  constructor(message: string, code = 400) {
    super(message);
    this.code = code;
  }
}

function touchAgent(name: string, patch: { status?: string; current_task?: number | null } = {}) {
  if (name === "human") return;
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
  assignee?: string | null;
  parent_id?: number | null;
  priority?: number;
  workdir?: string | null;
  depends_on?: number[];
}

export function createTask(input: NewTask, actor = "human"): Task {
  if (!input.title?.trim()) throw new BoardError("title is required");
  if (input.status && !STATUSES.includes(input.status)) throw new BoardError(`invalid status: ${input.status}`);
  const task = tx(() => {
    const t = now();
    const r = db
      .prepare(
        `INSERT INTO tasks (title, description, status, assignee, parent_id, priority, workdir, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.title.trim(),
        input.description ?? "",
        input.status ?? "todo",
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

export function listTasks(filter: { status?: string; assignee?: string; parent_id?: number } = {}): Task[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (filter.status) {
    const sts = filter.status.split(",");
    where.push(`status IN (${sts.map(() => "?").join(",")})`);
    args.push(...sts);
  }
  if (filter.assignee) {
    where.push("assignee = ?");
    args.push(filter.assignee);
  }
  if (filter.parent_id != null) {
    where.push("parent_id = ?");
    args.push(filter.parent_id);
  }
  const sql = `SELECT * FROM tasks ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY priority DESC, id ASC`;
  return db.prepare(sql).all(...args) as unknown as Task[];
}

export function getTask(id: number) {
  const task = getTaskRow(id);
  if (!task) throw new BoardError(`task ${id} not found`, 404);
  const messages = db.prepare("SELECT * FROM messages WHERE task_id = ? ORDER BY id").all(id) as unknown as Message[];
  const depends_on = (db.prepare("SELECT depends_on FROM task_deps WHERE task_id = ?").all(id) as { depends_on: number }[]).map(
    (r) => r.depends_on,
  );
  const subtasks = listTasks({ parent_id: id });
  return { ...task, depends_on, subtasks, messages };
}

export interface TaskPatch {
  title?: string;
  description?: string;
  status?: Status;
  assignee?: string | null;
  priority?: number;
  workdir?: string | null;
}

export function updateTask(id: number, patch: TaskPatch, actor = "human", note?: string): Task {
  if (patch.status && !STATUSES.includes(patch.status)) throw new BoardError(`invalid status: ${patch.status}`);
  const before = getTaskRow(id);
  if (!before) throw new BoardError(`task ${id} not found`, 404);
  const fields = (["title", "description", "status", "assignee", "priority", "workdir"] as const).filter((k) => k in patch);
  if (!fields.length && !note) return before;
  const task = tx(() => {
    if (fields.length) {
      const sets = fields.map((f) => `${f} = ?`);
      const vals = fields.map((f) => (patch[f] ?? null) as string | number | null);
      // leaving in_progress releases the claim
      const releasing = patch.status && patch.status !== "in_progress";
      db.prepare(
        `UPDATE tasks SET ${sets.join(", ")}, updated_at = ?${releasing ? ", claimed_by = NULL, lease_until = NULL" : ""} WHERE id = ?`,
      ).run(...vals, now(), id);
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
  return task;
}

export function deleteTask(id: number, actor = "human") {
  const r = db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
  if (!r.changes) throw new BoardError(`task ${id} not found`, 404);
  emit("task.deleted", actor, id);
}

// ---------- claiming ----------

const READY_SQL = `
  t.status = 'todo'
  AND NOT EXISTS (
    SELECT 1 FROM task_deps d JOIN tasks dt ON dt.id = d.depends_on
    WHERE d.task_id = t.id AND dt.status != 'done'
  )`;

/** Atomically claim a specific task, or the best ready one for this agent. */
export function claimTask(agent: string, opts: { taskId?: number; role?: string } = {}): Task | null {
  if (!agent) throw new BoardError("agent is required");
  const task = tx(() => {
    const leaseUntil = now() + LEASE_MS;
    let row: Task | undefined;
    if (opts.taskId != null) {
      row = db
        .prepare(
          `UPDATE tasks AS t SET status = 'in_progress', claimed_by = ?, lease_until = ?, updated_at = ?
           WHERE t.id = ? AND ${READY_SQL} AND (t.assignee IS NULL OR t.assignee IN (?, ?))
           RETURNING *`,
        )
        .get(agent, leaseUntil, now(), opts.taskId, agent, opts.role ?? agent) as unknown as Task | undefined;
      if (!row) {
        const t = getTaskRow(opts.taskId);
        if (!t) throw new BoardError(`task ${opts.taskId} not found`, 404);
        throw new BoardError(`task ${opts.taskId} is not claimable (status=${t.status}, assignee=${t.assignee ?? "-"}, or has unfinished deps)`, 409);
      }
    } else {
      row = db
        .prepare(
          `UPDATE tasks SET status = 'in_progress', claimed_by = ?, lease_until = ?, updated_at = ?
           WHERE id = (
             SELECT t.id FROM tasks t
             WHERE ${READY_SQL} AND (t.assignee IS NULL OR t.assignee IN (?, ?))
             ORDER BY (t.assignee IS NOT NULL) DESC, t.priority DESC, t.id ASC LIMIT 1
           )
           RETURNING *`,
        )
        .get(agent, leaseUntil, now(), agent, opts.role ?? agent) as unknown as Task | undefined;
    }
    if (row) {
      db.prepare("INSERT INTO messages (task_id, author, kind, body, created_at) VALUES (?, ?, 'status', ?, ?)").run(
        row.id,
        agent,
        `todo → in_progress (claimed by ${agent})`,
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

export function heartbeat(taskId: number, agent: string): Task {
  const row = db
    .prepare("UPDATE tasks SET lease_until = ? WHERE id = ? AND claimed_by = ? AND status = 'in_progress' RETURNING *")
    .get(now() + LEASE_MS, taskId, agent) as unknown as Task | undefined;
  if (!row) throw new BoardError(`task ${taskId} is not claimed by ${agent}`, 409);
  touchAgent(agent, { status: "working", current_task: taskId });
  return row;
}

/** Return tasks with an expired lease to 'todo'. */
export function reapExpiredLeases(): number {
  const rows = db
    .prepare(
      `UPDATE tasks SET status = 'todo', claimed_by = NULL, lease_until = NULL, updated_at = ?
       WHERE status = 'in_progress' AND lease_until IS NOT NULL AND lease_until < ?
       RETURNING id`,
    )
    .all(now(), now()) as { id: number }[];
  for (const r of rows) {
    db.prepare("INSERT INTO messages (task_id, author, kind, body, created_at) VALUES (?, 'system', 'system', ?, ?)").run(
      r.id,
      "lease expired → back to todo",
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
  const mentions = [...body.matchAll(/@([\w-]+)/g)].map((m) => m[1]);
  emit("message.created", author, taskId, { ...r, mentions });
  return r;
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
