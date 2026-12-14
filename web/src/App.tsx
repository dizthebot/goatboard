import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type Agent,
  agentColor,
  ago,
  api,
  type BoardEvent,
  duration,
  type InboxItem,
  type LogLine,
  type Run,
  type RunnerState,
  STATUSES,
  type Status,
  type Task,
  type TaskDetail,
} from "./api.ts";
import { type Lang, type ThemePref, usePrefs } from "./i18n.tsx";

// ---------------------------------------------------------------- live data

function useBoard() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [runner, setRunner] = useState<RunnerState | null>(null);
  const [events, setEvents] = useState<BoardEvent[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [connected, setConnected] = useState(false);
  const [tick, setTick] = useState(0); // bumps on every board event, so open panels refetch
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

  return { tasks, agents, runner, events, inbox, connected, tick, liveLogs: liveLogs.current, logTick, refresh };
}

// ---------------------------------------------------------------- small pieces

function Avatar({ name, size = 22, ring }: { name: string; size?: number; ring?: boolean }) {
  const c = agentColor(name);
  return (
    <span className={`avatar ${ring ? "ring" : ""}`} title={name} style={{ width: size, height: size, fontSize: size * 0.46, ["--c" as string]: c }}>
      {name === "human" ? "✦" : name.slice(0, 2)}
    </span>
  );
}

const Icon = {
  plus: (
    <svg viewBox="0 0 16 16" width="14" height="14">
      <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  ),
  close: (
    <svg viewBox="0 0 16 16" width="14" height="14">
      <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  ),
  search: (
    <svg viewBox="0 0 16 16" width="14" height="14">
      <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.6" fill="none" />
      <path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  ),
  at: (
    <svg viewBox="0 0 16 16" width="14" height="14">
      <circle cx="8" cy="8" r="2.6" stroke="currentColor" strokeWidth="1.6" fill="none" />
      <path d="M10.6 8v1.2a1.9 1.9 0 003.8 0V8A6.4 6.4 0 108 14.4" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" />
    </svg>
  ),
  pulse: (
    <svg viewBox="0 0 16 16" width="14" height="14">
      <path d="M1.5 8h3l2-5 3 10 2-5h3" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  stop: (
    <svg viewBox="0 0 16 16" width="11" height="11">
      <rect x="3" y="3" width="10" height="10" rx="2" fill="currentColor" />
    </svg>
  ),
  folder: (
    <svg viewBox="0 0 16 16" width="13" height="13">
      <path
        d="M2 4.5A1.5 1.5 0 013.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0114 6v5.5a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 11.5z"
        stroke="currentColor"
        strokeWidth="1.4"
        fill="none"
      />
    </svg>
  ),
  sub: (
    <svg viewBox="0 0 16 16" width="12" height="12">
      <path
        d="M4 2.5v6A2.5 2.5 0 006.5 11H13m0 0l-2.5-2.5M13 11l-2.5 2.5"
        stroke="currentColor"
        strokeWidth="1.5"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  lock: (
    <svg viewBox="0 0 16 16" width="11" height="11">
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" fill="currentColor" />
      <path d="M5.5 7V5a2.5 2.5 0 015 0v2" stroke="currentColor" strokeWidth="1.5" fill="none" />
    </svg>
  ),
  link: (
    <svg viewBox="0 0 16 16" width="12" height="12">
      <path
        d="M6.5 9.5l3-3M7 4.5l1-1a2.8 2.8 0 014 4l-1 1M9 11.5l-1 1a2.8 2.8 0 01-4-4l1-1"
        stroke="currentColor"
        strokeWidth="1.5"
        fill="none"
        strokeLinecap="round"
      />
    </svg>
  ),
  retry: (
    <svg viewBox="0 0 16 16" width="11" height="11">
      <path
        d="M13 8a5 5 0 11-1.5-3.5M13 2.5v2.5h-2.5"
        stroke="currentColor"
        strokeWidth="1.6"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  sun: (
    <svg viewBox="0 0 16 16" width="14" height="14">
      <circle cx="8" cy="8" r="3" stroke="currentColor" strokeWidth="1.5" fill="none" />
      <path
        d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  ),
  moon: (
    <svg viewBox="0 0 16 16" width="14" height="14">
      <path d="M13.5 9.5A5.5 5.5 0 016.5 2.5a5.5 5.5 0 107 7z" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinejoin="round" />
    </svg>
  ),
  monitor: (
    <svg viewBox="0 0 16 16" width="14" height="14">
      <rect x="2" y="3" width="12" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.5" fill="none" />
      <path d="M6 14h4M8 11v3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  ),
};

function Flag({ p }: { p: number }) {
  const { t: L } = usePrefs();
  if (!p) return null;
  return (
    <span className={`flag p${Math.min(p, 3)}`} title={L.priorityN(p)}>
      <svg viewBox="0 0 16 16" width="11" height="11">
        <path d="M3.5 14V2.5h8l-1.8 3 1.8 3h-8" fill="currentColor" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
      </svg>
      P{p}
    </span>
  );
}

/** Renders `code`, @mentions and #refs inside plain text. */
function Rich({ text, onOpen }: { text: string; onOpen?: (id: number) => void }) {
  const parts = text.split(/(`[^`\n]+`|@[\w-]+|#\d+)/g);
  return (
    <>
      {parts.map((p, i) => {
        // biome-ignore lint/suspicious/noArrayIndexKey: fragments of one immutable string
        if (/^`.+`$/.test(p)) return <code key={i}>{p.slice(1, -1)}</code>;
        if (/^@[\w-]+$/.test(p))
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: fragments of one immutable string
            <span key={i} className="mention agent-text" style={{ ["--c" as string]: agentColor(p.slice(1)) }}>
              {p}
            </span>
          );
        if (/^#\d+$/.test(p) && onOpen)
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: fragments of one immutable string
            <a key={i} onClick={() => onOpen(Number(p.slice(1)))}>
              {p}
            </a>
          );
        return p;
      })}
    </>
  );
}

const useWho = () => {
  const { t: L } = usePrefs();
  return (name: string) => (name === "human" ? L.you : name);
};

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
      if (e.key === "/") {
        e.preventDefault();
        document.querySelector<HTMLInputElement>(".search input")?.focus();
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
      (t) =>
        t.title.toLowerCase().includes(q) ||
        `#${t.id}` === q ||
        (t.assignee ?? "").toLowerCase().includes(q) ||
        (t.claimed_by ?? "").toLowerCase().includes(q),
    );
  }, [b.tasks, filter]);
  const byId = useMemo(() => new Map(b.tasks.map((t) => [t.id, t])), [b.tasks]);
  const agentNames = b.agents.filter((a) => a.configured && a.enabled !== false).map((a) => a.name);

  return (
    <div className="app">
      <Header b={b} onNew={() => setCreating({})} side={side} setSide={setSide} filter={filter} setFilter={setFilter} guard={guard} />
      <AgentsBar agents={b.agents} byId={byId} running={b.runner?.running ?? []} onOpen={setOpenId} />
      <div className="main">
        <Board tasks={shown} byId={byId} running={running} onOpen={setOpenId} onNew={(status) => setCreating({ status })} guard={guard} />
        {side === "activity" && <Activity events={b.events} onOpen={setOpenId} onClose={() => setSide(null)} />}
        {side === "inbox" && <Inbox items={b.inbox} onOpen={setOpenId} onClose={() => setSide(null)} />}
      </div>
      {openId != null && (
        <>
          <div className="scrim" onClick={() => setOpenId(null)} />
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
        </>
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

function PrefsSwitcher() {
  const { lang, setLang, theme, setTheme, t: L } = usePrefs();
  const themes: { v: ThemePref; icon: ReactNode }[] = [
    { v: "light", icon: Icon.sun },
    { v: "system", icon: Icon.monitor },
    { v: "dark", icon: Icon.moon },
  ];
  return (
    <div className="prefs">
      <div className="seg">
        {(["es", "en"] as Lang[]).map((l) => (
          <button type="button" key={l} aria-pressed={lang === l} className={lang === l ? "on" : ""} onClick={() => setLang(l)} title={L.language}>
            {l.toUpperCase()}
          </button>
        ))}
      </div>
      <div className="seg">
        {themes.map(({ v, icon }) => (
          <button
            type="button"
            key={v}
            aria-pressed={theme === v}
            aria-label={L.theme[v]}
            className={theme === v ? "on" : ""}
            onClick={() => setTheme(v)}
            title={L.theme[v]}
          >
            {icon}
          </button>
        ))}
      </div>
    </div>
  );
}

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
  const { t: L } = usePrefs();
  const r = b.runner;
  const pct = r ? Math.min(100, (r.spent_today / Math.max(r.daily_budget_usd, 0.01)) * 100) : 0;
  return (
    <header className="header">
      <div className="brand">
        <span className="logo">
          <i />
          <i />
          <i />
        </span>
        <span>Agent Board</span>
        <span className={`conn ${b.connected ? "on" : "off"}`} title={b.connected ? L.connOn : L.connOff} />
      </div>

      <label className="search">
        {Icon.search}
        <input placeholder={L.search} value={filter} onChange={(e) => setFilter(e.target.value)} />
        {filter ? (
          <button className="icon" onClick={() => setFilter("")}>
            {Icon.close}
          </button>
        ) : (
          <kbd>/</kbd>
        )}
      </label>

      <div className="spacer" />

      {r && (
        <div className={`runner ${r.enabled ? "on" : ""}`}>
          <label className="switch" title={L.runnerTitle}>
            <input type="checkbox" checked={r.enabled} onChange={(e) => guard(api.setRunner({ enabled: e.target.checked }))} />
            <span className="track" />
            <span className="switch-label">
              <b>{r.enabled ? L.agentsWorking : L.agentsPaused}</b>
              <small>{r.running.length ? L.nRunning(r.running.length) : r.enabled ? L.waitingTasks : L.enableToStart}</small>
            </span>
          </label>
          <div className="divider" />
          <label className="field" title={L.concurrencyTitle}>
            <small>{L.atOnce}</small>
            <input
              type="number"
              min={1}
              max={8}
              value={r.concurrency}
              onChange={(e) => guard(api.setRunner({ concurrency: Number(e.target.value) }))}
            />
          </label>
          <div className="divider" />
          <div className={`budget ${pct >= 100 ? "over" : pct > 75 ? "warn" : ""}`} title={L.budgetTitle}>
            <small>
              {L.spentOf(r.spent_today.toFixed(2))}
              <input
                type="number"
                min={0}
                step={1}
                defaultValue={r.daily_budget_usd}
                key={r.daily_budget_usd}
                onBlur={(e) => guard(api.setRunner({ daily_budget_usd: Number(e.target.value) }))}
              />
            </small>
            <div className="meter">
              <span style={{ width: `${pct}%` }} />
            </div>
          </div>
          {r.running.length > 0 && (
            <button className="danger small" onClick={() => confirm(L.confirmStopAll(r.running.length)) && guard(api.stopAll())}>
              {Icon.stop} {L.stopAll}
            </button>
          )}
        </div>
      )}

      <div className="header-actions">
        <PrefsSwitcher />
        <button
          className={`ghost icon-btn ${side === "inbox" ? "active" : ""}`}
          onClick={() => setSide(side === "inbox" ? null : "inbox")}
          title={L.mentionsTitle}
        >
          {Icon.at}
          {b.inbox.length > 0 && <span className="count">{b.inbox.length}</span>}
        </button>
        <button
          className={`ghost icon-btn ${side === "activity" ? "active" : ""}`}
          onClick={() => setSide(side === "activity" ? null : "activity")}
          title={L.activity}
        >
          {Icon.pulse}
        </button>
        <button className="primary" onClick={onNew} title={L.shortcut("n")}>
          {Icon.plus} {L.newTask}
        </button>
      </div>
    </header>
  );
}

function AgentsBar({ agents, byId, running, onOpen }: { agents: Agent[]; byId: Map<number, Task>; running: Run[]; onOpen: (id: number) => void }) {
  const { t: L } = usePrefs();
  if (!agents.length) return null;
  return (
    <div className="agents">
      {agents.map((a) => {
        const run = running.find((r) => r.agent === a.name);
        const taskId = run?.task_id ?? a.current_task;
        const task = taskId ? byId.get(taskId) : undefined;
        const working = !!run;
        const tip = a.configured
          ? L.agentTip(a.file ?? "", a.picks ?? "todo", !!a.unassigned, a.model, ago(a.last_seen))
          : L.externalAgentTip(ago(a.last_seen));
        return (
          <div
            key={a.name}
            className={`agent ${working ? "working" : ""} ${a.configured ? "" : "external"} ${a.enabled === false ? "disabled" : ""}`}
            title={tip}
            onClick={() => taskId && onOpen(taskId)}
            style={{ ["--c" as string]: agentColor(a.name) }}
          >
            <Avatar name={a.name} size={28} ring={working} />
            <div className="agent-info">
              <div className="agent-name">
                {a.name}
                {a.role && a.role !== a.name && <span className="muted"> · {a.role}</span>}
              </div>
              <div className="agent-doing">
                {working && task ? (
                  <>
                    <span className="typing">
                      <i />
                      <i />
                      <i />
                    </span>
                    {run!.kind === "mention" ? L.respondingIn : run!.kind === "review" ? L.reviewing : L.workingOn} #{task.id} {task.title}
                  </>
                ) : a.enabled === false ? (
                  L.disabled
                ) : (
                  <span className="muted">
                    {a.picks === "review" ? L.reviewsColumn : a.unassigned ? L.plansUnassigned : L.freeSeen(ago(a.last_seen))}
                  </span>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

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
  const { t: L } = usePrefs();
  const [over, setOver] = useState<Status | null>(null);
  const [dragging, setDragging] = useState(false);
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
    <div className={`board ${dragging ? "dragging" : ""}`} onDragStart={() => setDragging(true)} onDragEnd={() => setDragging(false)}>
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
              setDragging(false);
              const id = Number(e.dataTransfer.getData("text/task"));
              const t = byId.get(id);
              if (t && t.status !== s) guard(api.updateTask(id, { status: s, note: "moved on the board" }));
            }}
          >
            <header className="col-head" title={L.statusHint[s]}>
              <span className={`pill ${s}`} />
              <h2>{L.status[s]}</h2>
              <span className="col-count">{col.length}</span>
              <button className="icon add" onClick={() => onNew(s)} title={L.newTaskIn(L.status[s])}>
                {Icon.plus}
              </button>
            </header>
            <div className="cards">
              {col.map((t) => (
                <Card
                  key={t.id}
                  t={t}
                  run={running.get(t.id)}
                  sub={subCount.get(t.id)}
                  parent={t.parent_id ? byId.get(t.parent_id) : undefined}
                  onOpen={onOpen}
                />
              ))}
              {col.length === 0 && <div className="empty">{L.statusHint[s]}</div>}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function Card({
  t,
  run,
  sub,
  parent,
  onOpen,
}: {
  t: Task;
  run?: Run;
  sub?: { total: number; done: number };
  parent?: Task;
  onOpen: (id: number) => void;
}) {
  const { t: L } = usePrefs();
  const who = run?.agent ?? t.claimed_by ?? t.assignee;
  return (
    <article
      className={`card ${t.status} ${run ? "running" : ""}`}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData("text/task", String(t.id));
        e.dataTransfer.effectAllowed = "move";
      }}
      onClick={() => onOpen(t.id)}
      style={run ? { ["--c" as string]: agentColor(run.agent) } : undefined}
    >
      {parent && (
        <div className="card-parent" title={parent.title}>
          {Icon.sub} <span>{parent.title}</span>
        </div>
      )}
      <div className="title">{t.title}</div>
      {sub && (
        <div className="subprog" title={L.subtasksDone(sub.done, sub.total)}>
          <div className="bar">
            <span style={{ width: `${(sub.done / sub.total) * 100}%` }} />
          </div>
          <span>
            {sub.done}/{sub.total}
          </span>
        </div>
      )}
      <div className="card-foot">
        <span className="id">#{t.id}</span>
        <Flag p={t.priority} />
        {t.attempts > 0 && t.status !== "done" && (
          <span className="attempts" title={L.failedAttempts(t.attempts)}>
            {Icon.retry}
            {t.attempts}
          </span>
        )}
        <span className="spacer" />
        {run ? (
          <span className="live" title={L.agentWorking(run.agent)}>
            <span className="typing">
              <i />
              <i />
              <i />
            </span>
          </span>
        ) : t.claimed_by ? (
          <span className="claimed" title={L.claimedBy(t.claimed_by)}>
            {Icon.lock}
          </span>
        ) : (
          <span className="time">{ago(t.updated_at)}</span>
        )}
        {who ? <Avatar name={who} size={20} ring={!!run} /> : <span className="unassigned" title={L.unassignedTip} />}
      </div>
    </article>
  );
}

// ---------------------------------------------------------------- side panels

function useEventText() {
  const { t: L } = usePrefs();
  return (e: BoardEvent): string => {
    const p = e.payload ?? {};
    const st = (s: string) => L.status[s as Status] ?? s;
    switch (e.type) {
      case "task.created":
        return L.ev.created(p.title);
      case "task.updated":
        return p.before?.status !== p.after?.status ? L.ev.movedTo(st(p.after.status)) : L.ev.edited;
      case "task.deleted":
        return L.ev.deleted;
      case "task.claimed":
        return L.ev.claimed;
      case "task.released":
        return L.ev.released(st(p.status));
      case "task.lease_expired":
        return L.ev.leaseExpired;
      case "message.created":
        return L.ev.commented(String(p.body).slice(0, 90));
      case "run.started":
        return L.ev.started(p.kind);
      case "run.ended":
        return L.ev.ended(L.runStatus[p.status as Run["status"]] ?? p.status, p.cost_usd != null ? ` · $${p.cost_usd.toFixed(3)}` : "");
      case "settings.updated":
        return L.ev.settings;
      case "runner.budget_reached":
        return L.ev.budget(p.spent.toFixed(2));
      default:
        return e.type;
    }
  };
}

function SidePanel({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <aside className="side">
      <div className="side-head">
        <h3>{title}</h3>
        <button className="icon" onClick={onClose}>
          {Icon.close}
        </button>
      </div>
      {children}
    </aside>
  );
}

function Activity({ events, onOpen, onClose }: { events: BoardEvent[]; onOpen: (id: number) => void; onClose: () => void }) {
  const { t: L } = usePrefs();
  const text = useEventText();
  const who = useWho();
  return (
    <SidePanel title={L.activity} onClose={onClose}>
      <ul className="feed">
        {events
          .filter((e) => e.type !== "agent.updated")
          .map((e) => (
            <li key={e.id}>
              <Avatar name={e.actor} size={22} />
              <div>
                <div>
                  <b>{who(e.actor)}</b> {text(e)}
                </div>
                <div className="muted small">
                  {e.task_id != null && e.type !== "task.deleted" && (
                    <>
                      <a onClick={() => onOpen(e.task_id!)}>#{e.task_id}</a> ·{" "}
                    </>
                  )}
                  {L.ago(ago(e.created_at))}
                </div>
              </div>
            </li>
          ))}
        {!events.length && <p className="muted">{L.nothingYet}</p>}
      </ul>
    </SidePanel>
  );
}

function Inbox({ items, onOpen, onClose }: { items: InboxItem[]; onOpen: (id: number) => void; onClose: () => void }) {
  const { t: L } = usePrefs();
  return (
    <SidePanel title={L.mentionsTitle} onClose={onClose}>
      {!items.length && <p className="muted">{L.inboxEmpty}</p>}
      <ul className="feed">
        {items.map((m) => (
          <li key={m.id} className="inbox-item" onClick={() => onOpen(m.task_id)}>
            <Avatar name={m.author} size={26} />
            <div>
              <div className="inbox-task">
                <span className={`pill ${m.task_status}`} /> #{m.task_id} {m.task_title}
              </div>
              <div className="inbox-body">
                <Rich text={m.body} />
              </div>
              <div className="muted small">
                {m.author} · {L.ago(ago(m.created_at))}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </SidePanel>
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
  const { t: L, lang } = usePrefs();
  const who = useWho();
  const [t, setT] = useState<TaskDetail | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [missing, setMissing] = useState(false);
  const [draft, setDraft] = useState<{ title: string; description: string; workdir: string } | null>(null);
  const [comment, setComment] = useState("");
  const threadEnd = useRef<HTMLDivElement>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: tick is the refetch trigger for live board events
  useEffect(() => {
    api
      .task(id)
      .then((d) => {
        setT(d);
        setMissing(false);
      })
      .catch(() => setMissing(true));
    api
      .runs(id)
      .then(setRuns)
      .catch(() => {});
  }, [id, tick]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll to the end when a message arrives
  useEffect(() => threadEnd.current?.scrollIntoView({ block: "end" }), [t?.messages.length]);

  if (missing)
    return (
      <div className="panel">
        <div className="panel-head">
          <span className="spacer" />
          <button className="icon" onClick={onClose}>
            {Icon.close}
          </button>
        </div>
        <p className="muted" style={{ padding: "0 22px" }}>
          {L.taskMissing(id)}
        </p>
      </div>
    );
  if (!t) return <div className="panel" />;

  const save = (patch: Partial<Task> & { note?: string }) => guard(api.updateTask(t.id, patch));
  const editing = draft != null;
  const blockedBy = t.depends_on.filter((d) => byId.get(d)?.status !== "done");
  const subDone = t.subtasks.filter((s) => s.status === "done").length;
  const time = (ts: number) => fmtTime(ts, lang);

  return (
    <div className="panel">
      <div className="panel-head">
        <span className="id big">#{t.id}</span>
        <label className={`status-select ${t.status}`}>
          <span className={`pill ${t.status}`} />
          <select value={t.status} onChange={(e) => save({ status: e.target.value as Status })}>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {L.status[s]}
              </option>
            ))}
          </select>
        </label>
        <span className="spacer" />
        {!editing && (
          <button className="ghost small" onClick={() => setDraft({ title: t.title, description: t.description, workdir: t.workdir ?? "" })}>
            {L.edit}
          </button>
        )}
        <button
          className="ghost small danger-text"
          onClick={() => confirm(L.confirmDelete(t.id, t.title, t.subtasks.length > 0)) && guard(api.deleteTask(t.id).then(onClose))}
        >
          {L.delete}
        </button>
        <button className="icon" onClick={onClose} title={L.close}>
          {Icon.close}
        </button>
      </div>

      <div className="panel-body">
        {t.parent_id && (
          <a className="breadcrumb" onClick={() => onOpen(t.parent_id!)}>
            {Icon.sub} {L.subtaskOf(t.parent_id, byId.get(t.parent_id)?.title ?? "")}
          </a>
        )}

        {editing ? (
          <div className="edit">
            <input className="title-input" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
            <textarea
              rows={8}
              value={draft.description}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              placeholder={L.description}
            />
            <input
              className="mono"
              value={draft.workdir}
              onChange={(e) => setDraft({ ...draft, workdir: e.target.value })}
              placeholder={L.workdirPlaceholder}
            />
            <div className="row end">
              <button className="ghost" onClick={() => setDraft(null)}>
                {L.cancel}
              </button>
              <button
                className="primary"
                onClick={() =>
                  save({ title: draft.title, description: draft.description, workdir: draft.workdir.trim() || null }).then(() => setDraft(null))
                }
              >
                {L.save}
              </button>
            </div>
          </div>
        ) : (
          <>
            <h1 className="task-title">{t.title}</h1>
            {t.description ? (
              <div className="desc">
                <Rich text={t.description} onOpen={onOpen} />
              </div>
            ) : (
              <button className="ghost add-desc" onClick={() => setDraft({ title: t.title, description: "", workdir: t.workdir ?? "" })}>
                {L.addDescription}
              </button>
            )}
          </>
        )}

        <div className="props">
          <Prop label={L.assignedTo}>
            <div className="select-wrap">
              {t.assignee ? <Avatar name={t.assignee} size={18} /> : <span className="unassigned" />}
              <select value={t.assignee ?? ""} onChange={(e) => save({ assignee: e.target.value || null })}>
                <option value="">{L.unassignedPlanner}</option>
                {[...new Set([...agentNames, ...(t.assignee ? [t.assignee] : [])])].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </div>
          </Prop>
          <Prop label={L.priority}>
            <div className="select-wrap">
              <select value={t.priority} onChange={(e) => save({ priority: Number(e.target.value) })}>
                {[0, 1, 2, 3].map((p) => (
                  <option key={p} value={p}>
                    {L.priorityOpt(p)}
                  </option>
                ))}
              </select>
            </div>
          </Prop>
          {t.claimed_by && (
            <Prop label={L.claimedByLabel}>
              <Avatar name={t.claimed_by} size={18} /> {t.claimed_by}
              <span className="muted small">
                {L.until(t.lease_until ? new Date(t.lease_until).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" }) : "—")}
              </span>
            </Prop>
          )}
          <Prop label={L.directory}>
            {Icon.folder}
            <span className="mono ellipsis" title={t.workdir ?? ""}>
              {t.workdir ?? <span className="muted">{L.tempFolder}</span>}
            </span>
          </Prop>
          {t.depends_on.length > 0 && (
            <Prop label={L.dependsOn}>
              {t.depends_on.map((d) => (
                <a key={d} className={`dep ${byId.get(d)?.status === "done" ? "ok" : ""}`} onClick={() => onOpen(d)}>
                  {Icon.link} #{d}
                </a>
              ))}
              {blockedBy.length > 0 && <span className="muted small">{L.waitingN(blockedBy.length)}</span>}
            </Prop>
          )}
          <Prop label={L.created}>
            <span className="muted">{L.createdBy(t.created_by === "human" ? L.youObj : t.created_by, ago(t.created_at), t.attempts)}</span>
          </Prop>
        </div>

        <section>
          <div className="section-head">
            <h3>{L.subtasks}</h3>
            {t.subtasks.length > 0 && (
              <span className="muted small">
                {subDone}/{t.subtasks.length}
              </span>
            )}
            <span className="spacer" />
            <button className="ghost tiny" onClick={() => onNewSub(t)}>
              {Icon.plus} {L.add}
            </button>
          </div>
          {t.subtasks.length > 0 && (
            <ul className="subs">
              {t.subtasks.map((s) => (
                <li key={s.id} onClick={() => onOpen(s.id)} className={s.status}>
                  <span className={`pill ${s.status}`} />
                  <span className="sub-title">{s.title}</span>
                  <span className="muted small">{L.status[s.status]}</span>
                  {s.assignee && <Avatar name={s.assignee} size={18} />}
                </li>
              ))}
            </ul>
          )}
        </section>

        {runs.length > 0 && (
          <section>
            <div className="section-head">
              <h3>{L.runs}</h3>
              <span className="muted small">{L.totalCost(runs.reduce((a, r) => a + (r.cost_usd ?? 0), 0).toFixed(3))}</span>
            </div>
            {runs.map((r) => (
              <RunView key={r.id} run={r} live={liveLogs.get(r.id)} logTick={logTick} guard={guard} />
            ))}
          </section>
        )}

        <section className="thread">
          <div className="section-head">
            <h3>{L.conversation}</h3>
          </div>
          {t.messages.map((m) =>
            m.kind === "comment" ? (
              <div key={m.id} className={`msg ${m.author === "human" ? "mine" : ""}`}>
                <Avatar name={m.author} size={28} />
                <div className="bubble">
                  <div className="msg-head">
                    <b className="agent-text" style={{ ["--c" as string]: agentColor(m.author) }}>
                      {who(m.author)}
                    </b>
                    <span className="muted small">{time(m.created_at)}</span>
                  </div>
                  <div className="msg-body">
                    <Rich text={m.body} onOpen={onOpen} />
                  </div>
                </div>
              </div>
            ) : (
              <div key={m.id} className={`event-line ${m.kind}`}>
                <span className="event-dot" style={{ background: agentColor(m.author) }} />
                <span>
                  <b>{who(m.author)}</b> <Rich text={prettyStatus(m.body, L.status)} onOpen={onOpen} />
                </span>
                <span className="muted small">{time(m.created_at)}</span>
              </div>
            ),
          )}
          {t.messages.length === 0 && <div className="empty">{L.emptyThread}</div>}
          <div ref={threadEnd} />
        </section>
      </div>

      <form
        className="comment-box"
        onSubmit={(e) => {
          e.preventDefault();
          if (!comment.trim()) return;
          guard(api.comment(t.id, comment).then(() => setComment("")));
        }}
      >
        <Avatar name="human" size={28} />
        <textarea
          rows={2}
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          placeholder={L.commentPlaceholder}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) (e.currentTarget.form as HTMLFormElement).requestSubmit();
          }}
        />
        <button className="primary" disabled={!comment.trim()} title="⌘↵">
          {L.send}
        </button>
      </form>
    </div>
  );
}

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="prop">
      <div className="prop-label">{label}</div>
      <div className="prop-value">{children}</div>
    </div>
  );
}

const fmtTime = (ts: number, lang: Lang) => {
  const d = new Date(ts);
  const today = new Date().toDateString() === d.toDateString();
  return today
    ? d.toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleString(lang, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
};

/** "todo → in_progress (claimed by dev)" → "To do → In progress (claimed by dev)" */
const prettyStatus = (s: string, labels: Record<Status, string>) =>
  s.replace(
    /\b(backlog|todo|in_progress|review|blocked|done)\b(?= →|$| \(|:)|(?<=→ )(backlog|todo|in_progress|review|blocked|done)\b/g,
    (m) => labels[m as Status] ?? m,
  );

function RunView({ run, live, logTick, guard }: { run: Run; live?: LogLine[]; logTick: number; guard: Guard }) {
  const { t: L } = usePrefs();
  const isRunning = run.status === "running";
  const [open, setOpen] = useState(isRunning);
  const [log, setLog] = useState<LogLine[] | null>(null);
  const box = useRef<HTMLDivElement>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reload the log file when the run ends
  useEffect(() => {
    if (open)
      api
        .runLog(run.id)
        .then(setLog)
        .catch(() => {});
  }, [open, run.id, run.status]);

  // while running, the live stream may be ahead of the file snapshot
  const lines = isRunning && live && (!log || live.length > log.length) ? live : (log ?? []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow the log as new lines stream in
  useEffect(() => {
    if (open && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [open, lines.length, logTick]);

  return (
    <div className={`run ${run.status}`}>
      <div className="run-head" onClick={() => setOpen(!open)}>
        <span className={`caret ${open ? "open" : ""}`}>▸</span>
        <Avatar name={run.agent} size={20} ring={isRunning} />
        <b>{run.agent}</b>
        <span className="muted">{L.runKind[run.kind]}</span>
        <span className={`run-status ${run.status}`}>
          {isRunning && <span className="spinner" />}
          {L.runStatus[run.status]}
        </span>
        <span className="spacer" />
        <span className="muted small">{duration(run.started_at, run.ended_at)}</span>
        {run.cost_usd != null && <span className="cost">${run.cost_usd.toFixed(3)}</span>}
        {isRunning && (
          <button
            className="danger tiny"
            onClick={(e) => {
              e.stopPropagation();
              if (confirm(L.confirmKill(run.agent))) guard(api.killRun(run.id));
            }}
          >
            {Icon.stop} {L.stop}
          </button>
        )}
      </div>
      {open && (
        <div className="log" ref={box}>
          {lines.length === 0 && <div className="muted">{isRunning ? L.starting : L.noOutput}</div>}
          {lines.map((l, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the log only grows, lines never move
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
  const { t: L } = usePrefs();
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
    guard(api.createTask({ ...f, assignee: f.assignee || null, workdir: f.workdir.trim() || null }).then(onCreated));
  };

  const who = f.assignee || null;
  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="modal" onSubmit={submit} onKeyDown={(e) => e.key === "Escape" && onClose()}>
        <div className="modal-head">
          <h2>{f.parent_id ? L.newSubtaskOf(f.parent_id) : L.newTask}</h2>
          <button type="button" className="icon" onClick={onClose}>
            {Icon.close}
          </button>
        </div>
        <input
          className="title-input"
          // biome-ignore lint/a11y/noAutofocus: the user just opened this dialog; focus belongs in its first field
          autoFocus
          placeholder={L.whatToDo}
          value={f.title}
          onChange={(e) => setF({ ...f, title: e.target.value })}
        />
        <textarea rows={6} placeholder={L.descLong} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />

        <div className="assign">
          <span className="label">{L.assignTo}</span>
          <div className="chips">
            <button type="button" className={`chip-btn ${!who ? "on" : ""}`} onClick={() => setF({ ...f, assignee: "" })}>
              <span className="unassigned" /> {L.plannerDecides}
            </button>
            {agentNames.map((n) => (
              <button
                type="button"
                key={n}
                className={`chip-btn ${who === n ? "on" : ""}`}
                onClick={() => setF({ ...f, assignee: n })}
                style={{ ["--c" as string]: agentColor(n) }}
              >
                <Avatar name={n} size={18} /> {n}
              </button>
            ))}
          </div>
        </div>

        <div className="grid">
          <label>
            <span className="label">{L.column}</span>
            <select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as Status })}>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {L.status[s]}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="label">{L.priority}</span>
            <select value={f.priority} onChange={(e) => setF({ ...f, priority: Number(e.target.value) })}>
              {[0, 1, 2, 3].map((p) => (
                <option key={p} value={p}>
                  {L.priorityOpt(p)}
                </option>
              ))}
            </select>
          </label>
        </div>

        <label>
          <span className="label">{L.workdir}</span>
          <div className="input-icon">
            {Icon.folder}
            <input className="mono" placeholder="~/own_stuff/my-repo" value={f.workdir} onChange={(e) => setF({ ...f, workdir: e.target.value })} />
          </div>
          <span className="hint">{L.workdirHint}</span>
        </label>

        {open.length > 0 && (
          <label>
            <span className="label">{L.dependsOn}</span>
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
            <span className="hint">{L.dependsHint}</span>
          </label>
        )}

        <div className="row end">
          <button type="button" className="ghost" onClick={onClose}>
            {L.cancel}
          </button>
          <button className="primary" disabled={!f.title.trim()}>
            {L.createTask}
          </button>
        </div>
      </form>
    </div>
  );
}
