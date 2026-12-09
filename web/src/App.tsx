import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ago,
  api,
  duration,
  STATUS_LABEL,
  STATUSES,
  type Agent,
  type BoardEvent,
  type InboxItem,
  type LogLine,
  type Run,
  type RunnerState,
  type Status,
  type Task,
  type TaskDetail,
} from "./api.ts";

// ---------------------------------------------------------------- live data

function useBoard() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [runner, setRunner] = useState<RunnerState | null>(null);
  const [events, setEvents] = useState<BoardEvent[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [connected, setConnected] = useState(false);
  const [tick, setTick] = useState(0); // bumps on every board event, so open panels refetch
  const [lastEvent, setLastEvent] = useState<BoardEvent | null>(null);
  const liveLogs = useRef(new Map<number, LogLine[]>());
  const [logTick, setLogTick] = useState(0);

  const refresh = useCallback(async () => {
    const [t, a, r, e, i] = await Promise.all([api.tasks(), api.agents(), api.runner(), api.events(), api.inbox("human")]);
    setTasks(t);
    setAgents(a);
    setRunner(r);
    setEvents(e);
    setInbox(i);
  }, []);

  useEffect(() => {
    refresh().catch(() => {});
    let timer: number | undefined;
    const schedule = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => refresh().catch(() => {}), 120);
    };
    const es = new EventSource("/api/stream");
    es.onopen = () => {
      setConnected(true);
      schedule();
    };
    es.onerror = () => setConnected(false);
    const onEvent = (msg: MessageEvent) => {
      const ev = JSON.parse(msg.data) as BoardEvent;
      if (ev.type === "run.output") {
        const p = ev.payload as { run_id: number } & LogLine;
        const arr = liveLogs.current.get(p.run_id) ?? [];
        arr.push({ kind: p.kind, text: p.text });
        liveLogs.current.set(p.run_id, arr);
        setLogTick((n) => n + 1);
        return;
      }
      setLastEvent(ev);
      setTick((n) => n + 1);
      schedule();
    };
    for (const type of [
      "task.created",
      "task.updated",
      "task.deleted",
      "task.claimed",
      "task.released",
      "task.lease_expired",
      "message.created",
      "run.started",
      "run.ended",
      "run.output",
      "agent.updated",
      "settings.updated",
      "runner.budget_reached",
    ])
      es.addEventListener(type, onEvent);
    const poll = window.setInterval(() => refresh().catch(() => {}), 15_000); // relative times, safety net
    return () => {
      es.close();
      clearInterval(poll);
      clearTimeout(timer);
    };
  }, [refresh]);

  return { tasks, agents, runner, events, inbox, connected, tick, lastEvent, liveLogs: liveLogs.current, logTick, refresh };
}

// ---------------------------------------------------------------- app

export default function App() {
  const b = useBoard();
  const [openId, setOpenId] = useState<number | null>(() => Number(new URLSearchParams(location.search).get("task")) || null);
  const [creating, setCreating] = useState<Partial<Task> | null>(null);
  const [side, setSide] = useState<"activity" | "inbox" | null>(null);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const url = new URL(location.href);
    if (openId) url.searchParams.set("task", String(openId));
    else url.searchParams.delete("task");
    history.replaceState(null, "", url);
  }, [openId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest("input,textarea,select")) return;
      if (e.key === "n") {
        e.preventDefault();
        setCreating({});
      }
      if (e.key === "Escape") setOpenId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const guard = useCallback(
    (p: Promise<unknown>) =>
      p.catch((e: Error) => {
        setError(e.message);
        setTimeout(() => setError(null), 5000);
      }),
    [],
  );

  const running = useMemo(() => new Map((b.runner?.running ?? []).map((r) => [r.task_id, r])), [b.runner]);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return b.tasks;
    return b.tasks.filter(
      (t) => t.title.toLowerCase().includes(q) || `#${t.id}` === q || (t.assignee ?? "").toLowerCase().includes(q) || (t.claimed_by ?? "").toLowerCase().includes(q),
    );
  }, [b.tasks, filter]);
  const byId = useMemo(() => new Map(b.tasks.map((t) => [t.id, t])), [b.tasks]);
  const agentNames = b.agents.filter((a) => a.configured).flatMap((a) => [a.name, ...(a.role && a.role !== a.name ? [a.role] : [])]);

  return (
    <div className="app">
      <Header
        b={b}
        onNew={() => setCreating({})}
        side={side}
        setSide={setSide}
        filter={filter}
        setFilter={setFilter}
        guard={guard}
      />
      <AgentsBar agents={b.agents} onOpen={setOpenId} />
      <div className="main">
        <Board tasks={shown} byId={byId} running={running} onOpen={setOpenId} onNew={(status) => setCreating({ status })} guard={guard} />
        {side === "activity" && <Activity events={b.events} onOpen={setOpenId} />}
        {side === "inbox" && <Inbox items={b.inbox} onOpen={setOpenId} />}
      </div>
      {openId != null && (
        <TaskPanel
          key={openId}
          id={openId}
          tick={b.tick}
          logTick={b.logTick}
          liveLogs={b.liveLogs}
          agentNames={agentNames}
          byId={byId}
          onOpen={setOpenId}
          onClose={() => setOpenId(null)}
          onNewSub={(parent) => setCreating({ parent_id: parent.id, workdir: parent.workdir, assignee: "dev" })}
          guard={guard}
        />
      )}
      {creating && (
        <NewTask
          initial={creating}
          tasks={b.tasks}
          agentNames={agentNames}
          onClose={() => setCreating(null)}
          onCreated={(t) => {
            setCreating(null);
            setOpenId(t.id);
          }}
          guard={guard}
        />
      )}
      {error && <div className="toast">{error}</div>}
    </div>
  );
}

type Guard = (p: Promise<unknown>) => Promise<unknown>;
type B = ReturnType<typeof useBoard>;

// ---------------------------------------------------------------- header

function Header({
  b,
  onNew,
  side,
  setSide,
  filter,
  setFilter,
  guard,
}: {
  b: B;
  onNew: () => void;
  side: string | null;
  setSide: (s: "activity" | "inbox" | null) => void;
  filter: string;
  setFilter: (s: string) => void;
  guard: Guard;
}) {
  const r = b.runner;
  const overBudget = r && r.spent_today >= r.daily_budget_usd;
  return (
    <header className="header">
      <div className="brand">
        <span className="logo">▦</span> Agent Board
        <span className={`conn ${b.connected ? "on" : "off"}`} title={b.connected ? "live" : "disconnected"} />
      </div>
      <input className="search" placeholder="Filtrar…  (#id, título, agente)" value={filter} onChange={(e) => setFilter(e.target.value)} />
      <div className="spacer" />
      {r && (
        <div className={`runner ${r.enabled ? "on" : ""}`}>
          <label className="switch" title="Cuando está activo, los agentes cogen tareas solos">
            <input type="checkbox" checked={r.enabled} onChange={(e) => guard(api.setRunner({ enabled: e.target.checked }))} />
            <span />
            Runner {r.enabled ? "activo" : "en pausa"}
          </label>
          <label className="mini" title="Agentes a la vez">
            ×
            <input
              type="number"
              min={1}
              max={8}
              value={r.concurrency}
              onChange={(e) => guard(api.setRunner({ concurrency: Number(e.target.value) }))}
            />
          </label>
          <span className={`budget ${overBudget ? "over" : ""}`} title="Gasto de hoy / presupuesto diario (USD)">
            ${r.spent_today.toFixed(2)} /
            <input
              type="number"
              min={0}
              step={1}
              defaultValue={r.daily_budget_usd}
              key={r.daily_budget_usd}
              onBlur={(e) => guard(api.setRunner({ daily_budget_usd: Number(e.target.value) }))}
            />
          </span>
          {r.running.length > 0 && (
            <button className="danger small" onClick={() => confirm(`¿Parar los ${r.running.length} agentes en marcha y pausar el runner?`) && guard(api.stopAll())}>
              ■ Parar todo ({r.running.length})
            </button>
          )}
        </div>
      )}
      <button className={`ghost ${side === "inbox" ? "active" : ""}`} onClick={() => setSide(side === "inbox" ? null : "inbox")}>
        @human {b.inbox.length > 0 && <span className="count">{b.inbox.length}</span>}
      </button>
      <button className={`ghost ${side === "activity" ? "active" : ""}`} onClick={() => setSide(side === "activity" ? null : "activity")}>
        Actividad
      </button>
      <button className="primary" onClick={onNew} title="Atajo: n">
        + Nueva tarea
      </button>
    </header>
  );
}

function AgentsBar({ agents, onOpen }: { agents: Agent[]; onOpen: (id: number) => void }) {
  if (!agents.length) return null;
  return (
    <div className="agents">
      {agents.map((a) => (
        <div key={a.name} className={`agent ${a.status} ${a.configured ? "" : "external"} ${a.enabled === false ? "disabled" : ""}`} title={agentTitle(a)}>
          <span className="dot" />
          <b>{a.name}</b>
          {a.role && a.role !== a.name && <span className="muted">{a.role}</span>}
          {a.current_task ? (
            <a onClick={() => onOpen(a.current_task!)}>#{a.current_task}</a>
          ) : (
            <span className="muted">{a.enabled === false ? "deshabilitado" : a.status}</span>
          )}
        </div>
      ))}
    </div>
  );
}

const agentTitle = (a: Agent) =>
  a.configured
    ? `${a.file}\ncoge de: ${a.picks}${a.unassigned ? " (+ sin asignar)" : ""}\nmodelo: ${a.model ?? "default"}\nvisto hace ${ago(a.last_seen)}`
    : `agente externo (vía MCP/CLI)\nvisto hace ${ago(a.last_seen)}`;

// ---------------------------------------------------------------- board

function Board({
  tasks,
  byId,
  running,
  onOpen,
  onNew,
  guard,
}: {
  tasks: Task[];
  byId: Map<number, Task>;
  running: Map<number, Run>;
  onOpen: (id: number) => void;
  onNew: (s: Status) => void;
  guard: Guard;
}) {
  const [over, setOver] = useState<Status | null>(null);
  const subCount = useMemo(() => {
    const m = new Map<number, { total: number; done: number }>();
    for (const t of byId.values())
      if (t.parent_id) {
        const c = m.get(t.parent_id) ?? { total: 0, done: 0 };
        c.total++;
        if (t.status === "done") c.done++;
        m.set(t.parent_id, c);
      }
    return m;
  }, [byId]);

  return (
    <div className="board">
      {STATUSES.map((s) => {
        const col = tasks.filter((t) => t.status === s);
        return (
          <section
            key={s}
            className={`column ${s} ${over === s ? "over" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setOver(s);
            }}
            onDragLeave={() => setOver(null)}
            onDrop={(e) => {
              setOver(null);
              const id = Number(e.dataTransfer.getData("text/task"));
              const t = byId.get(id);
              if (t && t.status !== s) guard(api.updateTask(id, { status: s, note: "moved on the board" }));
            }}
          >
            <h2>
              <span className={`pill ${s}`} />
              {STATUS_LABEL[s]} <span className="muted">{col.length}</span>
              <button className="ghost tiny add" onClick={() => onNew(s)} title={`Nueva tarea en ${STATUS_LABEL[s]}`}>
                +
              </button>
            </h2>
            <div className="cards">
              {col.map((t) => (
                <Card key={t.id} t={t} run={running.get(t.id)} sub={subCount.get(t.id)} parent={t.parent_id ? byId.get(t.parent_id) : undefined} onOpen={onOpen} />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function Card({ t, run, sub, parent, onOpen }: { t: Task; run?: Run; sub?: { total: number; done: number }; parent?: Task; onOpen: (id: number) => void }) {
  return (
    <article
      className={`card ${run ? "running" : ""}`}
      draggable
      onDragStart={(e) => e.dataTransfer.setData("text/task", String(t.id))}
      onClick={() => onOpen(t.id)}
    >
      <div className="card-top">
        <span className="id">#{t.id}</span>
        {t.priority > 0 && <span className={`prio p${Math.min(t.priority, 3)}`}>P{t.priority}</span>}
        {t.attempts > 0 && t.status !== "done" && <span className="attempts" title="intentos fallidos">↻{t.attempts}</span>}
        <span className="spacer" />
        {run ? (
          <span className="live" title={`${run.agent} trabajando (${run.kind})`}>
            <span className="spinner" /> {run.agent}
          </span>
        ) : t.claimed_by ? (
          <span className="claimed">🔒 {t.claimed_by}</span>
        ) : null}
      </div>
      <div className="title">{t.title}</div>
      <div className="card-bottom">
        {t.assignee && <span className="chip">{t.assignee}</span>}
        {parent && <span className="muted small" title={parent.title}>↳ #{parent.id}</span>}
        {sub && (
          <span className="subprog" title="subtareas hechas">
            <span style={{ width: `${(sub.done / sub.total) * 100}%` }} />
            {sub.done}/{sub.total}
          </span>
        )}
        <span className="spacer" />
        <span className="muted small">{ago(t.updated_at)}</span>
      </div>
    </article>
  );
}

// ---------------------------------------------------------------- side panels

const EVENT_TEXT: Record<string, (e: BoardEvent) => string> = {
  "task.created": (e) => `creó «${e.payload.title}»`,
  "task.updated": (e) =>
    e.payload.before?.status !== e.payload.after?.status ? `movió a ${STATUS_LABEL[e.payload.after.status as Status]}` : "editó la tarea",
  "task.deleted": () => "borró la tarea",
  "task.claimed": () => "cogió la tarea",
  "task.released": (e) => `soltó la tarea → ${e.payload.status}`,
  "task.lease_expired": () => "plazo caducado",
  "message.created": (e) => `comentó: ${String(e.payload.body).slice(0, 90)}`,
  "run.started": (e) => `arrancó (${e.payload.kind})`,
  "run.ended": (e) => `terminó: ${e.payload.status}${e.payload.cost_usd != null ? ` · $${e.payload.cost_usd.toFixed(3)}` : ""}`,
  "agent.updated": (e) => `→ ${e.payload.status}`,
  "settings.updated": () => "cambió la configuración del runner",
  "runner.budget_reached": (e) => `presupuesto diario alcanzado ($${e.payload.spent.toFixed(2)})`,
};

function Activity({ events, onOpen }: { events: BoardEvent[]; onOpen: (id: number) => void }) {
  return (
    <aside className="side">
      <h3>Actividad</h3>
      <ul className="feed">
        {events
          .filter((e) => e.type !== "agent.updated")
          .map((e) => (
            <li key={e.id}>
              <span className="muted small">{ago(e.created_at)}</span> <b>{e.actor}</b>{" "}
              {e.task_id != null && e.type !== "task.deleted" && <a onClick={() => onOpen(e.task_id!)}>#{e.task_id}</a>}{" "}
              {(EVENT_TEXT[e.type] ?? (() => e.type))(e)}
            </li>
          ))}
      </ul>
    </aside>
  );
}

function Inbox({ items, onOpen }: { items: InboxItem[]; onOpen: (id: number) => void }) {
  return (
    <aside className="side">
      <h3>Te han mencionado</h3>
      {!items.length && <p className="muted">Nada pendiente. Los agentes escriben @human cuando necesitan algo de ti.</p>}
      <ul className="feed">
        {items.map((m) => (
          <li key={m.id} className="inbox-item" onClick={() => onOpen(m.task_id)}>
            <div>
              <a>#{m.task_id}</a> {m.task_title} <span className={`pill ${m.task_status}`} />
            </div>
            <div>
              <b>{m.author}</b>: {m.body}
            </div>
            <div className="muted small">hace {ago(m.created_at)}</div>
          </li>
        ))}
      </ul>
    </aside>
  );
}

// ---------------------------------------------------------------- task panel

function TaskPanel({
  id,
  tick,
  logTick,
  liveLogs,
  agentNames,
  byId,
  onOpen,
  onClose,
  onNewSub,
  guard,
}: {
  id: number;
  tick: number;
  logTick: number;
  liveLogs: Map<number, LogLine[]>;
  agentNames: string[];
  byId: Map<number, Task>;
  onOpen: (id: number) => void;
  onClose: () => void;
  onNewSub: (t: Task) => void;
  guard: Guard;
}) {
  const [t, setT] = useState<TaskDetail | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [missing, setMissing] = useState(false);
  const [draft, setDraft] = useState<{ title: string; description: string; workdir: string } | null>(null);
  const [comment, setComment] = useState("");
  const threadEnd = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api
      .task(id)
      .then((d) => {
        setT(d);
        setMissing(false);
      })
      .catch(() => setMissing(true));
    api.runs(id).then(setRuns).catch(() => {});
  }, [id, tick]);

  useEffect(() => threadEnd.current?.scrollIntoView({ block: "end" }), [t?.messages.length]);

  if (missing)
    return (
      <div className="panel">
        <button className="ghost close" onClick={onClose}>
          ✕
        </button>
        <p className="muted">La tarea #{id} no existe.</p>
      </div>
    );
  if (!t) return <div className="panel" />;

  const save = (patch: Partial<Task> & { note?: string }) => guard(api.updateTask(t.id, patch));
  const editing = draft != null;
  const blockedBy = t.depends_on.filter((d) => byId.get(d)?.status !== "done");

  return (
    <div className="panel">
      <div className="panel-head">
        <span className="id">#{t.id}</span>
        <select className={`status-select ${t.status}`} value={t.status} onChange={(e) => save({ status: e.target.value as Status })}>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </select>
        <span className="spacer" />
        {!editing && (
          <button className="ghost small" onClick={() => setDraft({ title: t.title, description: t.description, workdir: t.workdir ?? "" })}>
            Editar
          </button>
        )}
        <button
          className="ghost small danger-text"
          onClick={() => confirm(`¿Borrar #${t.id} «${t.title}»${t.subtasks.length ? " y sus subtareas" : ""}?`) && guard(api.deleteTask(t.id).then(onClose))}
        >
          Borrar
        </button>
        <button className="ghost close" onClick={onClose} title="Esc">
          ✕
        </button>
      </div>

      {editing ? (
        <div className="edit">
          <input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
          <textarea rows={8} value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} placeholder="Descripción" />
          <input value={draft.workdir} onChange={(e) => setDraft({ ...draft, workdir: e.target.value })} placeholder="Directorio de trabajo (repo), p. ej. ~/own_stuff/tagctl" />
          <div className="row">
            <button className="primary" onClick={() => save({ title: draft.title, description: draft.description, workdir: draft.workdir.trim() || null }).then(() => setDraft(null))}>
              Guardar
            </button>
            <button className="ghost" onClick={() => setDraft(null)}>
              Cancelar
            </button>
          </div>
        </div>
      ) : (
        <>
          <h1 className="task-title">{t.title}</h1>
          {t.description ? <div className="desc">{t.description}</div> : <div className="muted">Sin descripción</div>}
        </>
      )}

      <dl className="meta">
        <dt>Asignada a</dt>
        <dd>
          <select value={t.assignee ?? ""} onChange={(e) => save({ assignee: e.target.value || null })}>
            <option value="">— sin asignar (planner) —</option>
            {[...new Set([...agentNames, ...(t.assignee ? [t.assignee] : [])])].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </dd>
        <dt>Prioridad</dt>
        <dd>
          <select value={t.priority} onChange={(e) => save({ priority: Number(e.target.value) })}>
            {[0, 1, 2, 3].map((p) => (
              <option key={p} value={p}>
                {p === 0 ? "normal" : `P${p}`}
              </option>
            ))}
          </select>
        </dd>
        {t.claimed_by && (
          <>
            <dt>Cogida por</dt>
            <dd>
              {t.claimed_by} <span className="muted">· plazo hasta {t.lease_until ? new Date(t.lease_until).toLocaleTimeString() : "—"}</span>
            </dd>
          </>
        )}
        <dt>Directorio</dt>
        <dd className="mono">{t.workdir ?? <span className="muted">— (carpeta temporal)</span>}</dd>
        {t.parent_id && (
          <>
            <dt>Padre</dt>
            <dd>
              <a onClick={() => onOpen(t.parent_id!)}>
                #{t.parent_id} {byId.get(t.parent_id)?.title}
              </a>
            </dd>
          </>
        )}
        {t.depends_on.length > 0 && (
          <>
            <dt>Depende de</dt>
            <dd>
              {t.depends_on.map((d) => (
                <a key={d} className={`dep ${byId.get(d)?.status === "done" ? "ok" : ""}`} onClick={() => onOpen(d)}>
                  #{d}
                </a>
              ))}
              {blockedBy.length > 0 && <span className="muted"> · esperando {blockedBy.length}</span>}
            </dd>
          </>
        )}
        <dt>Creada</dt>
        <dd className="muted">
          por {t.created_by}, hace {ago(t.created_at)}
          {t.attempts > 0 && ` · ${t.attempts} intento(s) fallido(s)`}
        </dd>
      </dl>

      <section>
        <h3>
          Subtareas{" "}
          <button className="ghost tiny" onClick={() => onNewSub(t)}>
            + añadir
          </button>
        </h3>
        {t.subtasks.length ? (
          <ul className="subs">
            {t.subtasks.map((s) => (
              <li key={s.id} onClick={() => onOpen(s.id)}>
                <span className={`pill ${s.status}`} /> <span className="id">#{s.id}</span> {s.title} <span className="muted small">{s.assignee ?? ""}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      {runs.length > 0 && (
        <section>
          <h3>Ejecuciones</h3>
          {runs.map((r) => (
            <RunView key={r.id} run={r} live={liveLogs.get(r.id)} logTick={logTick} guard={guard} />
          ))}
        </section>
      )}

      <section className="thread">
        <h3>Conversación</h3>
        {t.messages.map((m) => (
          <div key={m.id} className={`msg ${m.kind} ${m.author === "human" ? "mine" : ""}`}>
            <div className="msg-head">
              <b>{m.author}</b> <span className="muted small">{new Date(m.created_at).toLocaleString()}</span>
            </div>
            <div className="msg-body">{highlight(m.body)}</div>
          </div>
        ))}
        <div ref={threadEnd} />
        <form
          className="comment-box"
          onSubmit={(e) => {
            e.preventDefault();
            if (!comment.trim()) return;
            guard(api.comment(t.id, comment).then(() => setComment("")));
          }}
        >
          <textarea
            rows={2}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            placeholder="Comentar… usa @dev, @planner, @reviewer para despertar a un agente (⌘↵ envía)"
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) (e.currentTarget.form as HTMLFormElement).requestSubmit();
            }}
          />
          <button className="primary" disabled={!comment.trim()}>
            Enviar
          </button>
        </form>
      </section>
    </div>
  );
}

const highlight = (s: string) =>
  s.split(/(@[\w-]+|#\d+)/g).map((p, i) => (/^[@#]/.test(p) ? <span key={i} className="mention">{p}</span> : p));

function RunView({ run, live, logTick, guard }: { run: Run; live?: LogLine[]; logTick: number; guard: Guard }) {
  const isRunning = run.status === "running";
  const [open, setOpen] = useState(isRunning);
  const [log, setLog] = useState<LogLine[] | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) api.runLog(run.id).then(setLog).catch(() => {});
  }, [open, run.id, run.status]);

  // while running, the live stream may be ahead of the file snapshot
  const lines = isRunning && live && (!log || live.length > log.length) ? live : (log ?? []);
  useEffect(() => {
    if (open && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [open, lines.length, logTick]);

  return (
    <div className={`run ${run.status}`}>
      <div className="run-head" onClick={() => setOpen(!open)}>
        <span className="caret">{open ? "▾" : "▸"}</span>
        <b>{run.agent}</b>
        <span className="muted">{run.kind}</span>
        <span className={`run-status ${run.status}`}>{isRunning ? <span className="spinner" /> : null}{run.status}</span>
        <span className="muted small">{duration(run.started_at, run.ended_at)}</span>
        {run.cost_usd != null && <span className="muted small">${run.cost_usd.toFixed(3)}</span>}
        <span className="spacer" />
        {isRunning && (
          <button
            className="danger tiny"
            onClick={(e) => {
              e.stopPropagation();
              if (confirm(`¿Parar a ${run.agent}? La tarea pasará a Blocked.`)) guard(api.killRun(run.id));
            }}
          >
            ■ Parar
          </button>
        )}
      </div>
      {open && (
        <div className="log" ref={box}>
          {lines.length === 0 && <div className="muted">{isRunning ? "Arrancando…" : "Sin salida"}</div>}
          {lines.map((l, i) => (
            <div key={i} className={`line ${l.kind}`}>
              {l.text}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- new task

function NewTask({
  initial,
  tasks,
  agentNames,
  onClose,
  onCreated,
  guard,
}: {
  initial: Partial<Task>;
  tasks: Task[];
  agentNames: string[];
  onClose: () => void;
  onCreated: (t: Task) => void;
  guard: Guard;
}) {
  const [f, setF] = useState({
    title: "",
    description: "",
    assignee: initial.assignee ?? "",
    priority: 0,
    workdir: initial.workdir ?? localStorage.getItem("lastWorkdir") ?? "",
    status: (initial.status ?? "todo") as Status,
    parent_id: initial.parent_id ?? null,
    depends_on: [] as number[],
  });
  const open = tasks.filter((t) => t.status !== "done");

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!f.title.trim()) return;
    if (f.workdir) localStorage.setItem("lastWorkdir", f.workdir);
    guard(
      api
        .createTask({
          ...f,
          assignee: f.assignee || null,
          workdir: f.workdir.trim() || null,
        })
        .then(onCreated),
    );
  };

  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="modal" onSubmit={submit} onKeyDown={(e) => e.key === "Escape" && onClose()}>
        <h2>{f.parent_id ? `Nueva subtarea de #${f.parent_id}` : "Nueva tarea"}</h2>
        <input autoFocus placeholder="Título" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
        <textarea
          rows={6}
          placeholder="Descripción: qué hay que hacer, criterios de aceptación, contexto…"
          value={f.description}
          onChange={(e) => setF({ ...f, description: e.target.value })}
        />
        <div className="grid">
          <label>
            Asignar a
            <select value={f.assignee} onChange={(e) => setF({ ...f, assignee: e.target.value })}>
              <option value="">— sin asignar (lo planifica el planner) —</option>
              {agentNames.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
          <label>
            Estado inicial
            <select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as Status })}>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABEL[s]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Prioridad
            <select value={f.priority} onChange={(e) => setF({ ...f, priority: Number(e.target.value) })}>
              {[0, 1, 2, 3].map((p) => (
                <option key={p} value={p}>
                  {p === 0 ? "normal" : `P${p}`}
                </option>
              ))}
            </select>
          </label>
          <label>
            Depende de
            <select
              multiple
              value={f.depends_on.map(String)}
              onChange={(e) => setF({ ...f, depends_on: [...e.target.selectedOptions].map((o) => Number(o.value)) })}
            >
              {open.map((t) => (
                <option key={t.id} value={t.id}>
                  #{t.id} {t.title}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label>
          Directorio de trabajo (repo git → worktree propio; vacío → carpeta temporal)
          <input className="mono" placeholder="~/own_stuff/mi-repo" value={f.workdir} onChange={(e) => setF({ ...f, workdir: e.target.value })} />
        </label>
        <div className="row end">
          <button type="button" className="ghost" onClick={onClose}>
            Cancelar
          </button>
          <button className="primary" disabled={!f.title.trim()}>
            Crear
          </button>
        </div>
      </form>
    </div>
  );
}
