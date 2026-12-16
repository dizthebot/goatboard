import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type Agent,
  type AgentConfig,
  agentColor,
  ago,
  api,
  type BoardEvent,
  type BoardNotification,
  type DiffFile,
  duration,
  ENGINES,
  type Engine,
  type Finding,
  type FindingMetrics,
  type ImportResult,
  type InboxItem,
  type LogLine,
  NOTIFY_KINDS,
  type NotifySettings,
  type PrMode,
  type Run,
  type RunnerState,
  SEVERITIES,
  type Severity,
  STATUSES,
  type Status,
  TASK_TYPES,
  type Task,
  type TaskDetail,
  type TaskDiff,
  type TaskType,
  TOKEN_ENGINES,
} from "./api.ts";
import { ENGINE_ICONS, ENGINE_NAMES } from "./engineIcons.tsx";

/** Most runs at once: the same as MAX_CONCURRENCY in src/runner.ts, which the server enforces. */
const MAX_CONCURRENCY = 32;

import { type Lang, type ThemePref, usePrefs } from "./i18n.tsx";

// ---------------------------------------------------------------- live data

function useBoard() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [runner, setRunner] = useState<RunnerState | null>(null);
  const [events, setEvents] = useState<BoardEvent[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [connected, setConnected] = useState(false);
  const [tick, setTick] = useState(0); // bumps on every board event, so the open task refetches
  const liveLogs = useRef(new Map<number, LogLine[]>());
  const [logTick, setLogTick] = useState(0);

  const refresh = useCallback(async () => {
    const [t, a, r, e, i] = await Promise.all([api.tasks(), api.agents(), api.runner(), api.events(), api.needsYou()]);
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
    // a notification (src/notify.ts) changes nothing on the board: the App decides whether to show it
    es.addEventListener("notification", (msg: MessageEvent) =>
      window.dispatchEvent(new CustomEvent("board-notification", { detail: (JSON.parse(msg.data) as BoardEvent).payload })),
    );
    for (const type of [
      "task.created",
      "task.updated",
      "task.deleted",
      "task.claimed",
      "task.released",
      "task.lease_expired",
      "task.handled",
      "task.pr",
      "task.merge",
      "findings.imported",
      "finding.dismissed",
      "finding.restored",
      "message.created",
      "run.started",
      "run.ended",
      "run.output",
      "agent.updated",
      "settings.updated",
      "runner.budget_reached",
      "runner.token_limit_reached",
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

type Guard = (p: Promise<unknown>) => Promise<unknown>;
type B = ReturnType<typeof useBoard>;
type View = { kind: "all" } | { kind: "needs" } | { kind: "running" } | { kind: "security" } | { kind: "activity" } | { kind: "agent"; name: string };

/** Groups in the order you want to look at them: what moves first, what's finished last. */
const GROUPS: Status[] = ["in_progress", "blocked", "review", "todo", "backlog", "done"];

// ---------------------------------------------------------------- icons

const svg = (size: number, children: ReactNode) => (
  <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
    {children}
  </svg>
);
const stroke = { stroke: "currentColor", strokeWidth: 1.5, fill: "none", strokeLinecap: "round", strokeLinejoin: "round" } as const;

const Icon = {
  plus: svg(14, <path d="M8 3.5v9M3.5 8h9" {...stroke} strokeWidth={1.7} />),
  close: svg(14, <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" {...stroke} strokeWidth={1.7} />),
  search: svg(
    14,
    <>
      <circle cx="7" cy="7" r="4.25" {...stroke} />
      <path d="M10.2 10.2L13.5 13.5" {...stroke} />
    </>,
  ),
  list: svg(15, <path d="M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01" {...stroke} strokeWidth={1.6} />),
  at: svg(
    15,
    <>
      <circle cx="8" cy="8" r="2.5" {...stroke} />
      <path d="M10.5 8v1a2 2 0 004 0V8a6.5 6.5 0 10-2.6 5.2" {...stroke} />
    </>,
  ),
  bolt: svg(15, <path d="M9 1.8L3.5 9h4l-.5 5.2L12.5 7h-4z" {...stroke} />),
  pulse: svg(15, <path d="M1.5 8h3l2-5 3 10 2-5h3" {...stroke} />),
  stop: svg(10, <rect x="3" y="3" width="10" height="10" rx="2.2" fill="currentColor" />),
  folder: svg(
    13,
    <path
      d="M2 4.5A1.5 1.5 0 013.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0114 6v5.5a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 11.5z"
      {...stroke}
      strokeWidth={1.4}
    />,
  ),
  sub: svg(12, <path d="M4 2.5v6A2.5 2.5 0 006.5 11H13m0 0l-2.5-2.5M13 11l-2.5 2.5" {...stroke} />),
  link: svg(12, <path d="M6.5 9.5l3-3M7 4.5l1-1a2.8 2.8 0 014 4l-1 1M9 11.5l-1 1a2.8 2.8 0 01-4-4l1-1" {...stroke} />),
  retry: svg(11, <path d="M13 8a5 5 0 11-1.5-3.5M13 2.5v2.5h-2.5" {...stroke} strokeWidth={1.6} />),
  shield: svg(15, <path d="M8 1.8l5 1.9v4.1c0 3.1-2.1 5.6-5 6.6-2.9-1-5-3.5-5-6.6V3.7z M5.8 8l1.6 1.6 2.9-3.1" {...stroke} />),
  lock: svg(
    11,
    <>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" fill="currentColor" />
      <path d="M5.5 7V5a2.5 2.5 0 015 0v2" {...stroke} />
    </>,
  ),
  edit: svg(14, <path d="M10.5 2.8l2.7 2.7L6 12.7l-3.4.7.7-3.4z" {...stroke} />),
  trash: svg(14, <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.2a1 1 0 001 .8h3.8a1 1 0 001-.8l.6-8.2" {...stroke} />),
  dots: svg(
    14,
    <>
      <circle cx="3.5" cy="8" r="1.25" fill="currentColor" />
      <circle cx="8" cy="8" r="1.25" fill="currentColor" />
      <circle cx="12.5" cy="8" r="1.25" fill="currentColor" />
    </>,
  ),
  chevron: svg(12, <path d="M5 6.5l3 3 3-3" {...stroke} strokeWidth={1.6} />),
  refresh: svg(14, <path d="M12.8 6.5A5 5 0 1 0 13 9.5M13 3v3.5H9.5" {...stroke} />),
  sun: svg(
    14,
    <>
      <circle cx="8" cy="8" r="2.8" {...stroke} />
      <path d="M8 1.5v1.3M8 13.2v1.3M1.5 8h1.3M13.2 8h1.3M3.4 3.4l.9.9M11.7 11.7l.9.9M3.4 12.6l.9-.9M11.7 4.3l.9-.9" {...stroke} />
    </>,
  ),
  moon: svg(14, <path d="M13.5 9.5A5.5 5.5 0 016.5 2.5a5.5 5.5 0 107 7z" {...stroke} />),
  monitor: svg(
    14,
    <>
      <rect x="2" y="3" width="12" height="8" rx="1.5" {...stroke} />
      <path d="M6 14h4M8 11v3" {...stroke} />
    </>,
  ),
  globe: svg(
    14,
    <>
      <circle cx="8" cy="8" r="6" {...stroke} />
      <path d="M2 8h12M8 2c1.8 1.7 2.6 3.7 2.6 6S9.8 12.3 8 14C6.2 12.3 5.4 10.3 5.4 8S6.2 3.7 8 2z" {...stroke} />
    </>,
  ),
  gear: svg(
    15,
    <>
      <circle cx="8" cy="8" r="2.2" {...stroke} />
      <path d="M8 1.8v1.6M8 12.6v1.6M14.2 8h-1.6M3.4 8H1.8M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1M12.4 12.4l-1.1-1.1M4.7 4.7L3.6 3.6" {...stroke} />
      <circle cx="8" cy="8" r="4.6" {...stroke} />
    </>,
  ),
  enter: svg(12, <path d="M13 3.5v4a2 2 0 01-2 2H3.5m0 0L6 7M3.5 9.5L6 12" {...stroke} />),
};

function StatusIcon({ s, size = 14 }: { s: Status; size?: number }) {
  const c = `var(--s-${s})`;
  const r = 6;
  const C = 2 * Math.PI * 3;
  return (
    <svg className={`status-icon ${s}`} viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" style={{ color: c }}>
      {s === "backlog" && <circle cx="8" cy="8" r={r} fill="none" stroke="currentColor" strokeWidth="1.6" strokeDasharray="2.2 2.1" />}
      {s !== "backlog" && s !== "done" && s !== "blocked" && <circle cx="8" cy="8" r={r} fill="none" stroke="currentColor" strokeWidth="1.6" />}
      {(s === "in_progress" || s === "review") && (
        <circle
          cx="8"
          cy="8"
          r="3"
          fill="none"
          stroke="currentColor"
          strokeWidth="6"
          strokeDasharray={`${s === "in_progress" ? C * 0.5 : C * 0.75} ${C}`}
          transform="rotate(-90 8 8)"
        />
      )}
      {s === "blocked" && (
        <>
          <circle cx="8" cy="8" r="7" fill="currentColor" />
          <path d="M8 4.6v4.2" stroke="var(--on-status)" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="8" cy="11.2" r="1" fill="var(--on-status)" />
        </>
      )}
      {s === "done" && (
        <>
          <circle cx="8" cy="8" r="7" fill="currentColor" />
          <path d="M5 8.2l2 2 4-4.2" stroke="var(--on-status)" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
    </svg>
  );
}

/** One glyph per task type. Plain tasks get a neutral square so rows stay quiet. */
function TypeIcon({ type, size = 14 }: { type: TaskType; size?: number }) {
  const common = { viewBox: "0 0 16 16", width: size, height: size, className: `type-icon ${type}` };
  if (type === "bug")
    return (
      <svg {...common} aria-hidden="true">
        <ellipse cx="8" cy="9.2" rx="3.6" ry="4.4" fill="currentColor" />
        <path
          d="M8 5v8.4M4.2 7.4L2 6.4M11.8 7.4L14 6.4M4 10h-2.2M12 10h2.2M4.4 12.4l-1.8 1.2M11.6 12.4l1.8 1.2M6 3.4L5.2 2M10 3.4l.8-1.4"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinecap="round"
        />
        <path d="M8 5.2v8" stroke="var(--on-status)" strokeWidth="1" />
      </svg>
    );
  if (type === "epic")
    return (
      <svg {...common} aria-hidden="true">
        <rect x="1.5" y="1.5" width="13" height="13" rx="3.5" fill="currentColor" />
        <path d="M9 3.8L5.4 8.6h3l-1 3.6 3.6-4.8h-3z" fill="var(--on-status)" />
      </svg>
    );
  if (type === "feature")
    return (
      <svg {...common} aria-hidden="true">
        <path d="M8 1.8l1.5 4.2 4.3.2-3.4 2.7 1.2 4.3L8 10.7l-3.6 2.5 1.2-4.3-3.4-2.7 4.3-.2z" fill="currentColor" />
      </svg>
    );
  return (
    <svg {...common} aria-hidden="true">
      <rect x="2.5" y="2.5" width="11" height="11" rx="3" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}

function PriorityIcon({ p }: { p: number }) {
  if (p >= 3)
    return (
      <svg className="prio urgent" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <rect x="1.5" y="1.5" width="13" height="13" rx="3.5" fill="currentColor" />
        <path d="M8 4.5v4.3" stroke="var(--on-status)" strokeWidth="1.8" strokeLinecap="round" />
        <circle cx="8" cy="11.3" r="1" fill="var(--on-status)" />
      </svg>
    );
  return (
    <svg className={`prio ${p ? "" : "none"}`} viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      {p === 0 ? (
        <path d="M3 8h2M7 8h2M11 8h2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      ) : (
        [0, 1, 2].map((i) => (
          <rect key={i} x={2.5 + i * 4} y={10 - i * 3.5} width="3" height={4 + i * 3.5} rx="1" fill="currentColor" opacity={i < p ? 1 : 0.25} />
        ))
      )}
    </svg>
  );
}

function Avatar({ name, size = 20, live }: { name: string; size?: number; live?: boolean }) {
  return (
    <span
      className={`avatar ${live ? "live" : ""}`}
      title={name}
      style={{ width: size, height: size, fontSize: Math.max(9, size * 0.5), ["--c" as string]: agentColor(name) }}
    >
      {name === "human" ? "✦" : name.slice(0, 1).toUpperCase()}
    </span>
  );
}

/** The GoatBoard mark: a goat in profile knocked out of a round seal. Follows the theme's text colour. */
function Goat({ size = 22 }: { size?: number }) {
  return (
    <svg className="goat" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <circle cx="12" cy="12" r="12" fill="currentColor" />
      <g transform="translate(2.4 1.6) scale(.8)" fill="var(--sidebar)">
        <path d="M10.2 9.2C9.6 6.6 8.2 4.8 6 4.4c-.6-.1-.9.5-.4.8 1.8 1 2.6 2.6 2.9 4.6z" />
        <path d="M9.6 11c-1.6-.4-3.8 0-5 1.2-.3.3-.1.7.3.7 1.7.2 3.5-.1 4.9-.7z" />
        <path
          fillRule="evenodd"
          d="M6.5 21c-.3-4 .1-8.4 1.9-10.8C9.8 8.4 12.2 7.6 14 8.3c1.8.7 3.8 2.3 5.2 3.9.8.9.6 2.4-.8 2.7-1.4.3-3 .1-4.1.7-.9.5-1.1 2-.9 5.4zm7.1-10.6a.8.8 0 1 0 0 1.6.8.8 0 0 0 0-1.6z"
        />
        <path d="M15.3 15c-.3 1.4 0 2.8.9 3.8.3.4.8.2.8-.2 0-1.2.2-2.5.7-3.7z" />
      </g>
    </svg>
  );
}

function Kbd({ children }: { children: ReactNode }) {
  return <kbd>{children}</kbd>;
}

function Typing() {
  return (
    <span className="typing" aria-hidden="true">
      <i />
      <i />
      <i />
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
            <span key={i} className="mention" style={{ ["--c" as string]: agentColor(p.slice(1)) }}>
              {p}
            </span>
          );
        if (/^#\d+$/.test(p) && onOpen)
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: fragments of one immutable string
            <a key={i} className="ref" onClick={() => onOpen(Number(p.slice(1)))}>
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

// ---------------------------------------------------------------- menus

interface MenuItem {
  key: string;
  label: ReactNode;
  icon?: ReactNode;
  active?: boolean;
  hint?: string;
  onSelect: () => void;
}

/** A button that opens a small floating list. Closes on outside click, Escape or a pick. */
function Menu({
  trigger,
  items,
  className = "",
  align = "left",
  label,
}: {
  trigger: ReactNode;
  items: MenuItem[];
  className?: string;
  align?: "left" | "right";
  /** title and accessible name for a trigger that is only an icon */
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && (e.stopPropagation(), setOpen(false));
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);
  return (
    <div className={`menu-wrap ${className}`} ref={ref}>
      <button
        type="button"
        className={`menu-trigger ${open ? "open" : ""}`}
        title={label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen(!open);
        }}
      >
        {trigger}
      </button>
      {open && (
        <div className={`menu ${align}`}>
          {items.map((it) => (
            <button
              type="button"
              key={it.key}
              className={`menu-item ${it.active ? "active" : ""}`}
              onClick={(e) => {
                e.stopPropagation();
                setOpen(false);
                it.onSelect();
              }}
            >
              {it.icon && <span className="menu-icon">{it.icon}</span>}
              <span className="menu-label">{it.label}</span>
              {it.hint && <span className="menu-hint">{it.hint}</span>}
              {it.active && <span className="menu-check">✓</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function StatusMenu({ t, guard, withLabel }: { t: Task; guard: Guard; withLabel?: boolean }) {
  const { t: L } = usePrefs();
  return (
    <Menu
      className="status-menu"
      trigger={
        <>
          <StatusIcon s={t.status} />
          {withLabel && <span>{L.status[t.status]}</span>}
        </>
      }
      items={STATUSES.map((s, i) => ({
        key: s,
        label: L.status[s],
        icon: <StatusIcon s={s} />,
        active: s === t.status,
        hint: String(i + 1),
        onSelect: () => s !== t.status && guard(api.updateTask(t.id, { status: s })),
      }))}
    />
  );
}

// ---------------------------------------------------------------- app

export default function App() {
  const b = useBoard();
  const { t: L } = usePrefs();
  const [openId, setOpenId] = useState<number | null>(() => Number(new URLSearchParams(location.search).get("task")) || null);
  const [view, setView] = useState<View>({ kind: "all" });

  // what needs you, in the tab's title: seen from any other tab
  useEffect(() => {
    document.title = b.inbox.length ? `(${b.inbox.length}) GoatBoard` : "GoatBoard";
  }, [b.inbox.length]);

  // a desktop notification when the board needs you and is not in front of you (turned on per browser, in Settings)
  useEffect(() => {
    const on = (e: Event) => {
      const n = (e as CustomEvent<BoardNotification>).detail;
      if (browserNotifyState() !== "on") return;
      if (n.kind !== "test" && document.visibilityState === "visible" && document.hasFocus()) return;
      const note = new Notification(L.notifyTitle[n.kind], { body: L.notifyBody(n), tag: `${n.kind}-${n.task_id ?? ""}` });
      note.onclick = () => {
        window.focus();
        if (n.task_id) setOpenId(n.task_id);
        note.close();
      };
    };
    window.addEventListener("board-notification", on);
    return () => window.removeEventListener("board-notification", on);
  }, [L]);
  const [creating, setCreating] = useState<Partial<Task> | null>(null);
  const [importing, setImporting] = useState(false);
  const [palette, setPalette] = useState(false);
  const [agentEdit, setAgentEdit] = useState<{ name: string | null } | null>(null);
  const [filter, setFilter] = useState("");
  const [hideDone, setHideDone] = useState(() => localStorage.getItem("hideDone") === "1");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const url = new URL(location.href);
    if (openId) url.searchParams.set("task", String(openId));
    else url.searchParams.delete("task");
    history.replaceState(null, "", url);
  }, [openId]);

  const guard = useCallback(
    (p: Promise<unknown>) =>
      p.catch((e: Error) => {
        setError(e.message);
        setTimeout(() => setError(null), 5000);
      }),
    [],
  );

  const running = useMemo(() => new Map((b.runner?.running ?? []).map((r) => [r.task_id, r])), [b.runner]);
  const byId = useMemo(() => new Map(b.tasks.map((t) => [t.id, t])), [b.tasks]);
  const needsYou = useMemo(() => new Set(b.inbox.map((m) => m.task_id)), [b.inbox]);
  const agentNames = b.agents.filter((a) => a.configured && a.enabled !== false).map((a) => a.name);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return b.tasks.filter((t) => {
      if (view.kind === "running" && !running.has(t.id) && !t.claimed_by) return false;
      if (view.kind === "needs" && !needsYou.has(t.id)) return false;
      if (view.kind === "security" && !t.finding_severity) return false;
      if (view.kind === "agent" && t.assignee !== view.name && t.claimed_by !== view.name && running.get(t.id)?.agent !== view.name) return false;
      if (hideDone && t.status === "done" && view.kind !== "needs") return false;
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        `#${t.id}` === q ||
        t.type === q ||
        L.taskType[t.type].toLowerCase() === q ||
        (t.assignee ?? "").toLowerCase().includes(q) ||
        (t.claimed_by ?? "").toLowerCase().includes(q)
      );
    });
  }, [b.tasks, filter, view, running, needsYou, hideDone, L]);

  /** Work the runner would start if it were on: open tasks for an agent, reviews, and unanswered mentions. */
  const waiting = useMemo(
    () => b.tasks.filter((t) => (t.status === "todo" || t.status === "review") && !t.claimed_by && !t.merge_state).length,
    [b.tasks],
  );

  /** The rows in display order, for j/k. */
  const ordered = useMemo(() => GROUPS.flatMap((s) => visible.filter((t) => t.status === s)), [visible]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => !p);
        return;
      }
      if ((e.target as HTMLElement).closest("input,textarea,select,[contenteditable]") || palette || creating || agentEdit) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const move = (d: number) => {
        if (!ordered.length) return;
        const i = ordered.findIndex((t) => t.id === openId);
        const next = ordered[Math.max(0, Math.min(ordered.length - 1, i < 0 ? 0 : i + d))];
        setOpenId(next.id);
        if (view.kind === "activity") setView({ kind: "all" });
      };
      if (e.key === "j" || e.key === "ArrowDown") e.preventDefault(), move(1);
      else if (e.key === "k" || e.key === "ArrowUp") e.preventDefault(), move(-1);
      else if (e.key === "c" || e.key === "n") e.preventDefault(), setCreating({});
      else if (e.key === "/") e.preventDefault(), document.querySelector<HTMLInputElement>(".filter input")?.focus();
      else if (e.key === "Escape") setOpenId(null);
      else if (openId && /^[1-6]$/.test(e.key)) {
        const s = STATUSES[Number(e.key) - 1];
        if (byId.get(openId)?.status !== s) guard(api.updateTask(openId, { status: s }));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ordered, openId, palette, creating, agentEdit, view, byId, guard]);

  // keep the selected row in view while moving with the keyboard
  useEffect(() => {
    if (openId) document.querySelector(`[data-row="${openId}"]`)?.scrollIntoView({ block: "nearest" });
  }, [openId]);

  const title =
    view.kind === "all"
      ? L.allTasks
      : view.kind === "needs"
        ? L.needsYou
        : view.kind === "running"
          ? L.runningView
          : view.kind === "security"
            ? L.security
            : view.kind === "activity"
              ? L.activity
              : view.name;

  return (
    <div className={`app ${openId != null ? "has-detail" : ""}`}>
      <Sidebar b={b} view={view} setView={setView} onPalette={() => setPalette(true)} onEditAgent={(name) => setAgentEdit({ name })} guard={guard} />

      <main className="list-pane">
        <div className="topbar">
          <h1>
            {view.kind === "agent" && <Avatar name={view.name} size={20} />}
            {title}
          </h1>
          {view.kind !== "activity" && <span className="count">{visible.length}</span>}
          {view.kind === "agent" && b.agents.some((a) => a.name === view.name && a.configured) && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => setAgentEdit({ name: view.name })}
              title={L.editAgent(view.name)}
              aria-label={L.editAgent(view.name)}
            >
              {Icon.gear}
            </button>
          )}
          <span className="grow" />
          {view.kind !== "activity" && (
            <>
              <label className="filter">
                {Icon.search}
                <input placeholder={L.filter} value={filter} onChange={(e) => setFilter(e.target.value)} />
                {filter ? (
                  <button type="button" className="icon-btn tiny" onClick={() => setFilter("")} aria-label={L.close}>
                    {Icon.close}
                  </button>
                ) : (
                  <Kbd>/</Kbd>
                )}
              </label>
              <button
                type="button"
                className={`chip ${hideDone ? "on" : ""}`}
                onClick={() => {
                  localStorage.setItem("hideDone", hideDone ? "0" : "1");
                  setHideDone(!hideDone);
                }}
              >
                {hideDone ? L.showDone : L.hideDone}
              </button>
            </>
          )}
          {view.kind === "activity" && (
            <a className="btn ghost" href="/api/audit" download title={L.exportAuditTip}>
              {Icon.pulse}
              {L.exportAudit}
            </a>
          )}
          {view.kind === "security" && (
            <button type="button" className="btn ghost" onClick={() => setImporting(true)}>
              {Icon.shield}
              {L.importBtn}
            </button>
          )}
          <button type="button" className="btn primary" onClick={() => setCreating({})} title={L.shortcut("C")}>
            {Icon.plus}
            {L.newTask}
            <Kbd>C</Kbd>
          </button>
        </div>

        {b.runner && !b.runner.enabled && waiting > 0 && (
          <div className="paused-banner">
            <span className="paused-dot" />
            <span className="grow">{L.pausedBanner(waiting)}</span>
            <button type="button" className="btn primary small" onClick={() => guard(api.setRunner({ enabled: true }))}>
              {Icon.bolt}
              {L.startAgents}
            </button>
          </div>
        )}

        {view.kind === "security" && b.tasks.some((t) => t.finding_severity) && <SecurityStats tick={b.tick} onOpen={setOpenId} />}

        {view.kind === "activity" ? (
          <ActivityList events={b.events} onOpen={setOpenId} />
        ) : (
          <>
            {view.kind === "needs" && b.inbox.length > 0 && <InboxStrip items={b.inbox} onOpen={setOpenId} guard={guard} />}
            <TaskList
              tasks={visible}
              byId={byId}
              running={running}
              needsYou={needsYou}
              selected={openId}
              onOpen={setOpenId}
              onNew={(status) => setCreating({ status })}
              guard={guard}
              empty={
                view.kind === "security" ? (
                  <>
                    <b>{L.noFindings}</b>
                    <span>{L.noFindingsHint}</span>
                    <button type="button" className="btn primary small" onClick={() => setImporting(true)}>
                      {Icon.shield}
                      {L.importReport}
                    </button>
                  </>
                ) : undefined
              }
            />
          </>
        )}
      </main>

      <section className="detail-pane">
        {openId != null ? (
          <TaskDetailView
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
            prMode={b.runner?.pull_requests ?? "off"}
            guard={guard}
          />
        ) : (
          <EmptyDetail />
        )}
      </section>

      {palette && (
        <Palette
          b={b}
          agentNames={agentNames}
          openId={openId}
          onClose={() => setPalette(false)}
          onOpen={(id) => {
            setOpenId(id);
            if (view.kind === "activity") setView({ kind: "all" });
          }}
          onNew={(initial) => setCreating(initial ?? {})}
          onEditAgent={(name) => setAgentEdit({ name })}
          onImport={() => setImporting(true)}
          setView={setView}
          guard={guard}
        />
      )}
      {importing && (
        <ImportDialog
          onClose={() => setImporting(false)}
          onShow={() => {
            setImporting(false);
            setView({ kind: "security" });
          }}
          guard={guard}
        />
      )}
      {agentEdit && (
        <AgentEditor
          key={agentEdit.name ?? "new"}
          name={agentEdit.name}
          onClose={() => setAgentEdit(null)}
          onSaved={(name) => {
            setAgentEdit(null);
            setView({ kind: "agent", name });
            b.refresh().catch(() => {});
          }}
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

// ---------------------------------------------------------------- sidebar

function Sidebar({
  b,
  view,
  setView,
  onPalette,
  onEditAgent,
  guard,
}: {
  b: B;
  view: View;
  setView: (v: View) => void;
  onPalette: () => void;
  onEditAgent: (name: string | null) => void;
  guard: Guard;
}) {
  const { t: L } = usePrefs();
  const r = b.runner;
  const nav = (v: View, icon: ReactNode, label: string, count?: number, alert?: boolean) => {
    const on = v.kind === view.kind && (v.kind !== "agent" || (view.kind === "agent" && view.name === v.name));
    return (
      <button type="button" className={`nav-item ${on ? "on" : ""}`} onClick={() => setView(v)}>
        <span className="nav-icon">{icon}</span>
        <span className="nav-label">{label}</span>
        {count != null && count > 0 && <span className={`nav-count ${alert ? "alert" : ""}`}>{count}</span>}
      </button>
    );
  };

  return (
    <aside className="sidebar">
      <div className="ws">
        <Goat />
        <span className="ws-name">GoatBoard</span>
        <span className={`conn ${b.connected ? "on" : "off"}`} title={b.connected ? L.connOn : L.connOff} />
      </div>

      <button type="button" className="search-btn" onClick={onPalette}>
        {Icon.search}
        <span>{L.searchOrCommand}</span>
        <Kbd>⌘K</Kbd>
      </button>

      <nav className="nav">
        {nav({ kind: "all" }, Icon.list, L.allTasks, b.tasks.length)}
        {nav({ kind: "needs" }, Icon.at, L.needsYou, b.inbox.length, true)}
        {nav({ kind: "running" }, Icon.bolt, L.runningView, r?.running.length)}
        {nav(
          { kind: "security" },
          Icon.shield,
          L.security,
          b.tasks.filter((t) => t.finding_severity && !t.finding_dismissed && t.status !== "done").length,
        )}
        {nav({ kind: "activity" }, Icon.pulse, L.activity)}
      </nav>

      {
        <>
          <div className="nav-head">
            <span>{L.agents}</span>
            <button type="button" className="icon-btn tiny" onClick={() => onEditAgent(null)} title={L.newAgent} aria-label={L.newAgent}>
              {Icon.plus}
            </button>
          </div>
          <nav className="nav">
            {b.agents.map((a) => {
              const run = r?.running.find((x) => x.agent === a.name);
              const on = view.kind === "agent" && view.name === a.name;
              const tip = a.configured
                ? L.agentTip(a.file ?? "", a.picks ?? "todo", !!a.unassigned, a.model, ago(a.last_seen))
                : L.externalAgentTip(ago(a.last_seen));
              return (
                <div key={a.name} className={`agent-row ${a.configured ? "has-menu" : ""}`}>
                  <button
                    type="button"
                    className={`nav-item agent ${on ? "on" : ""} ${a.enabled === false ? "disabled" : ""}`}
                    onClick={() => setView({ kind: "agent", name: a.name })}
                    title={tip}
                  >
                    <Avatar name={a.name} size={18} live={!!run} />
                    <span className="nav-label">{a.name}</span>
                    {run ? (
                      <span className="agent-busy" title={L.agentWorking(a.name)}>
                        <Typing />
                      </span>
                    ) : a.enabled === false ? (
                      <span className="nav-count">{L.disabled}</span>
                    ) : null}
                  </button>
                  {/* only agents with a file in agents/ can be edited; external ones just talk through MCP */}
                  {a.configured && (
                    <Menu
                      className="agent-menu"
                      align="right"
                      label={L.agentActions(a.name)}
                      trigger={Icon.dots}
                      items={[
                        { key: "edit", label: L.edit, icon: Icon.edit, onSelect: () => onEditAgent(a.name) },
                        {
                          key: "delete",
                          label: L.delete,
                          icon: Icon.trash,
                          onSelect: () => {
                            if (!confirm(L.confirmDeleteAgent(a.name))) return;
                            guard(
                              api.deleteAgent(a.name).then(() => {
                                if (on) setView({ kind: "all" });
                              }),
                            );
                          },
                        },
                      ]}
                    />
                  )}
                </div>
              );
            })}
          </nav>
        </>
      }

      <div className="grow" />

      {r && <RunnerCard r={r} guard={guard} />}
      <Settings r={r} guard={guard} />
    </aside>
  );
}

function RunnerCard({ r, guard }: { r: RunnerState; guard: Guard }) {
  const { t: L } = usePrefs();
  const pct = Math.min(100, (r.spent_today / Math.max(r.daily_budget_usd, 0.01)) * 100);
  return (
    <div className={`runner ${r.enabled ? "on" : ""}`}>
      <label className="switch" title={L.runnerTitle}>
        <input type="checkbox" checked={r.enabled} onChange={(e) => guard(api.setRunner({ enabled: e.target.checked }))} />
        <span className="track" />
        <span className="switch-text">
          <b>{r.enabled ? L.agentsWorking : L.agentsPaused}</b>
          <small>{r.running.length ? L.nRunning(r.running.length) : r.enabled ? L.waitingTasks : L.enableToStart}</small>
        </span>
      </label>

      <div className={`budget ${pct >= 100 ? "over" : pct > 75 ? "warn" : ""}`} title={L.budgetTitle}>
        <div className="runner-row">
          <span>{L.today}</span>
          <span className="money">
            <b>${r.spent_today.toFixed(2)}</b> {L.of} ${r.daily_budget_usd}
          </span>
        </div>
        <div className="meter">
          <span style={{ width: `${pct}%` }} />
        </div>
      </div>
      <EngineTokens r={r} />

      {r.running.length > 0 && (
        <button type="button" className="btn danger block" onClick={() => confirm(L.confirmStopAll(r.running.length)) && guard(api.stopAll())}>
          {Icon.stop} {L.stopAll}
        </button>
      )}
    </div>
  );
}

/** 1234 → 1.2k, 2000000 → 2M: tokens at a glance. */
export function fmtTokens(n: number): string {
  const short = (v: number, unit: string) => `${Number(v.toFixed(v < 10 ? 1 : 0))}${unit}`;
  if (n >= 1e9) return short(n / 1e9, "B");
  if (n >= 1e6) return short(n / 1e6, "M");
  if (n >= 1e3) return short(n / 1e3, "k");
  return String(Math.round(n));
}

/** "500k", "2M", "1.5m", "1000" → tokens; "" → null (no limit); anything else → undefined. */
export function parseTokens(s: string): number | null | undefined {
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*([kmb])?\s*$/i.exec(s);
  if (!s.trim()) return null;
  if (!m) return undefined;
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[(m[2] ?? "").toLowerCase() as "k" | "m" | "b"] ?? 1;
  return Math.round(Number(m[1].replace(",", ".")) * mult);
}

/** Today's tokens per engine in the runner card: the engines that used some, or have a limit. */
function EngineTokens({ r }: { r: RunnerState }) {
  const { t: L } = usePrefs();
  const rows = ENGINES.filter((e) => r.tokens_today[e] || r.daily_token_limits[e] != null);
  if (!rows.length) return null;
  return (
    <div className="engine-tokens" title={L.tokensTitle}>
      {rows.map((e) => {
        const t = r.tokens_today[e];
        const used = t ? t.in + t.out : 0;
        const limit = r.daily_token_limits[e];
        const pct = limit != null ? Math.min(100, (used / Math.max(limit, 1)) * 100) : 0;
        return (
          <div key={e} className={`budget ${limit != null && used >= limit ? "over" : pct > 75 ? "warn" : ""}`}>
            <div className="runner-row">
              <span className="engine-name">
                <span className="engine-logo">{ENGINE_ICONS[e]}</span>
                {e}
              </span>
              <span className="money">
                <b>{fmtTokens(used)}</b>
                {limit != null ? ` ${L.of} ${fmtTokens(limit)}` : ` ${L.tokensShort}`}
              </span>
            </div>
            {limit != null && (
              <div className="meter">
                <span style={{ width: `${pct}%` }} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Everything you set once and rarely touch: language, theme and the runner's limits. */
function Settings({ r, guard }: { r: RunnerState | null; guard: Guard }) {
  const { lang, setLang, theme, setTheme, t: L } = usePrefs();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && (e.stopPropagation(), setOpen(false));
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const themes: { v: ThemePref; icon: ReactNode }[] = [
    { v: "light", icon: Icon.sun },
    { v: "system", icon: Icon.monitor },
    { v: "dark", icon: Icon.moon },
  ];
  // the server keeps it between 1 and MAX_CONCURRENCY (runner.ts)
  const setConc = (n: number) => guard(api.setRunner({ concurrency: Math.max(1, Math.min(MAX_CONCURRENCY, n)) }));

  return (
    <div className="settings" ref={ref}>
      <button type="button" className={`nav-item settings-btn ${open ? "on" : ""}`} onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="nav-icon">{Icon.gear}</span>
        <span className="nav-label">{L.settings}</span>
      </button>
      {open && (
        <div className="settings-pop" role="dialog" aria-label={L.settings}>
          <div className="set-section">{L.appearance}</div>
          <div className="set-row">
            <span>{L.language}</span>
            <div className="seg">
              {(["en", "es"] as Lang[]).map((l) => (
                <button type="button" key={l} aria-pressed={lang === l} className={lang === l ? "on" : ""} onClick={() => setLang(l)}>
                  {l === "en" ? "English" : "Español"}
                </button>
              ))}
            </div>
          </div>
          <div className="set-row">
            <span>{L.themeLabel}</span>
            <div className="seg">
              {themes.map(({ v, icon }) => (
                <button
                  type="button"
                  key={v}
                  aria-pressed={theme === v}
                  className={theme === v ? "on" : ""}
                  onClick={() => setTheme(v)}
                  title={L.theme[v]}
                >
                  {icon}
                  <span>{L.themeShort[v]}</span>
                </button>
              ))}
            </div>
          </div>

          {r && (
            <>
              <div className="set-section">{L.agents}</div>
              <div className="set-row" title={L.concurrencyTitle}>
                <span>{L.atOnce}</span>
                <span className="stepper">
                  <button type="button" onClick={() => setConc(r.concurrency - 1)} disabled={r.concurrency <= 1} aria-label="−">
                    −
                  </button>
                  <b>{r.concurrency}</b>
                  <button type="button" onClick={() => setConc(r.concurrency + 1)} disabled={r.concurrency >= MAX_CONCURRENCY} aria-label="+">
                    +
                  </button>
                </span>
              </div>
              <label className="set-row" title={L.budgetTitle}>
                <span>{L.dailyBudget}</span>
                <span className="money-input">
                  $
                  <input
                    type="number"
                    min={0}
                    step={1}
                    defaultValue={r.daily_budget_usd}
                    key={r.daily_budget_usd}
                    onBlur={(e) => guard(api.setRunner({ daily_budget_usd: Number(e.target.value) }))}
                    onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                  />
                </span>
              </label>
              <TokenLimits r={r} guard={guard} />
              <div className="set-section">GitHub · GitLab</div>
              <div className="set-row stack" title={L.prModeTitle}>
                <span>{L.pullRequests}</span>
                <div className="seg">
                  {(["off", "open", "ask", "auto"] as PrMode[]).map((m) => (
                    <button
                      type="button"
                      key={m}
                      aria-pressed={r.pull_requests === m}
                      className={r.pull_requests === m ? "on" : ""}
                      onClick={() => guard(api.setRunner({ pull_requests: m }))}
                    >
                      {L.prMode[m]}
                    </button>
                  ))}
                </div>
              </div>
              <div className="set-hint">{L.prModeHint[r.pull_requests]}</div>
              <div className="set-section">{L.security}</div>
              <div className="set-row" title={L.securityGateTitle}>
                <span>{L.securityGate}</span>
                <div className="seg">
                  {[false, true].map((on) => (
                    <button
                      type="button"
                      key={String(on)}
                      aria-pressed={r.security_gate === on}
                      className={r.security_gate === on ? "on" : ""}
                      onClick={() => guard(api.setRunner({ security_gate: on }))}
                    >
                      {on ? L.on : L.off}
                    </button>
                  ))}
                </div>
              </div>
              <div className="set-hint">{L.securityGateHint(r.security_gate)}</div>
              {r.security_gate && (
                <label className="set-paths">
                  <span>{L.sensitivePaths}</span>
                  <textarea
                    className="mono"
                    rows={5}
                    spellCheck={false}
                    defaultValue={r.sensitive_paths.join("\n")}
                    key={r.sensitive_paths.join("|")}
                    onBlur={(e) => guard(api.setRunner({ sensitive_paths: e.target.value.split("\n") }))}
                  />
                  <span className="set-hint">{L.sensitivePathsHint}</span>
                </label>
              )}
            </>
          )}
          <NotificationSettings guard={guard} />
        </div>
      )}
    </div>
  );
}

/** A daily token limit per engine: empty is none. */
function TokenLimits({ r, guard }: { r: RunnerState; guard: Guard }) {
  const { t: L } = usePrefs();
  const [bad, setBad] = useState<Engine | null>(null);
  const save = (e: Engine, input: HTMLInputElement) => {
    const v = parseTokens(input.value);
    if (v === undefined) {
      setBad(e);
      return;
    }
    setBad(null);
    if (v === (r.daily_token_limits[e] ?? null)) {
      input.value = v == null ? "" : fmtTokens(v);
      return;
    }
    guard(api.setRunner({ daily_token_limits: { [e]: v } as RunnerState["daily_token_limits"] }));
  };
  return (
    <>
      <div className="set-row stack token-limits" title={L.tokenLimitsHint}>
        <span>{L.tokenLimits}</span>
        <div className="token-grid">
          {TOKEN_ENGINES.map((e) => {
            const limit = r.daily_token_limits[e];
            return (
              <label key={e} className={`token-limit ${bad === e ? "bad" : ""}`}>
                <span className="engine-name">
                  <span className="engine-logo">{ENGINE_ICONS[e]}</span>
                  {e}
                </span>
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder={L.noLimit}
                  defaultValue={limit == null ? "" : fmtTokens(limit)}
                  key={`${e}-${limit ?? ""}`}
                  aria-invalid={bad === e}
                  onBlur={(ev) => save(e, ev.currentTarget)}
                  onKeyDown={(ev) => ev.key === "Enter" && ev.currentTarget.blur()}
                />
              </label>
            );
          })}
        </div>
      </div>
      <div className="set-hint">{bad ? L.tokenLimitInvalid : L.tokenLimitsHint}</div>
    </>
  );
}

/** Desktop notifications in this browser: on only if the person turned them on here and the browser allows them. */
function browserNotifyState(): "on" | "off" | "denied" | "unsupported" {
  if (!("Notification" in window)) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  return localStorage.getItem("notify") === "1" && Notification.permission === "granted" ? "on" : "off";
}

function NotificationSettings({ guard }: { guard: Guard }) {
  const { t: L } = usePrefs();
  const [s, setS] = useState<NotifySettings | null>(null);
  const [browser, setBrowser] = useState(browserNotifyState);
  const [url, setUrl] = useState("");
  const [tested, setTested] = useState<string | null>(null);
  useEffect(() => {
    api.notifications().then(setS, () => {});
  }, []);
  const save = (p: Parameters<typeof api.setNotifications>[0]) =>
    guard(
      api.setNotifications(p).then((next) => {
        setS(next);
        setTested(null);
        if ("webhook_url" in p) setUrl("");
      }),
    );
  const setBrowserOn = async (on: boolean) => {
    if (on && Notification.permission !== "granted") await Notification.requestPermission();
    localStorage.setItem("notify", on ? "1" : "0");
    setBrowser(browserNotifyState());
  };
  const test = () =>
    guard(
      api.testNotification().then((r) => {
        setTested(r.skipped ? L.testSent(false) : r.ok ? L.testSent(true) : L.lastDelivery(false, r.error));
        api.notifications().then(setS, () => {});
      }),
    );
  if (!s) return null;
  return (
    <>
      <div className="set-section">{L.notifications}</div>
      <div className="set-row">
        <span>{L.browserNotify}</span>
        <div className="seg">
          {[false, true].map((on) => (
            <button
              type="button"
              key={String(on)}
              aria-pressed={(browser === "on") === on}
              className={(browser === "on") === on ? "on" : ""}
              disabled={on && (browser === "denied" || browser === "unsupported")}
              onClick={() => setBrowserOn(on)}
            >
              {on ? L.on : L.off}
            </button>
          ))}
        </div>
      </div>
      <div className="set-hint">{L.browserNotifyHint(browser)}</div>
      <div className="set-kinds">
        <span>{L.notifyWhen}</span>
        {NOTIFY_KINDS.map((k) => (
          <label key={k} className="check">
            <input type="checkbox" checked={s.kinds[k]} onChange={(e) => save({ kinds: { [k]: e.target.checked } })} />
            {L.notifyKind[k]}
          </label>
        ))}
      </div>
      <div className="set-webhook">
        <span>{L.webhook}</span>
        {s.webhook && (
          <div className="set-webhook-now">
            <span className="mono">{L.webhookSet(s.webhook.url, s.webhook.format)}</span>
            <button type="button" className="link-btn" onClick={() => save({ webhook_url: null })}>
              {L.remove}
            </button>
          </div>
        )}
        <form
          className="set-webhook-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (url.trim()) save({ webhook_url: url.trim() });
          }}
        >
          <input
            className="mono"
            type="url"
            placeholder="https://hooks.slack.com/services/…"
            value={url}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setUrl(e.target.value)}
          />
          <button type="submit" className="btn" disabled={!url.trim()}>
            {L.save}
          </button>
        </form>
        <span className="set-hint">{L.webhookHint}</span>
        <div className="set-webhook-now">
          <button type="button" className="link-btn" onClick={test}>
            {L.sendTest}
          </button>
          <span className="set-hint">{tested ?? (s.last_delivery && L.lastDelivery(s.last_delivery.ok, s.last_delivery.error))}</span>
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- list

function TaskList({
  tasks,
  byId,
  running,
  needsYou,
  selected,
  onOpen,
  onNew,
  guard,
  empty,
}: {
  tasks: Task[];
  byId: Map<number, Task>;
  running: Map<number, Run>;
  needsYou: Set<number>;
  selected: number | null;
  onOpen: (id: number) => void;
  onNew: (s: Status) => void;
  guard: Guard;
  /** what an empty list says, instead of the default */
  empty?: ReactNode;
}) {
  const { t: L } = usePrefs();
  const [collapsed, setCollapsed] = useState<Set<Status>>(() => new Set());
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

  if (!tasks.length)
    return (
      <div className="list-empty">
        <div className="empty-art" aria-hidden="true">
          <StatusIcon s="done" size={28} />
        </div>
        {empty ?? (
          <>
            <b>{L.noTasks}</b>
            <span>{L.noTasksHint}</span>
          </>
        )}
      </div>
    );

  return (
    <div className="list">
      {GROUPS.map((s) => {
        const rows = tasks.filter((t) => t.status === s);
        if (!rows.length) return null;
        const isCollapsed = collapsed.has(s);
        return (
          <section key={s} className={`group ${s}`}>
            <header className="group-head" title={L.statusHint[s]}>
              <button
                type="button"
                className={`collapse ${isCollapsed ? "closed" : ""}`}
                onClick={() => {
                  const next = new Set(collapsed);
                  if (isCollapsed) next.delete(s);
                  else next.add(s);
                  setCollapsed(next);
                }}
              >
                {Icon.chevron}
                <StatusIcon s={s} />
                <span className="group-name">{L.status[s]}</span>
                <span className="group-count">{rows.length}</span>
              </button>
              <span className="grow" />
              <button
                type="button"
                className="icon-btn"
                onClick={() => onNew(s)}
                title={L.newTaskIn(L.status[s])}
                aria-label={L.newTaskIn(L.status[s])}
              >
                {Icon.plus}
              </button>
            </header>
            {!isCollapsed &&
              rows.map((t) => (
                <Row
                  key={t.id}
                  t={t}
                  run={running.get(t.id)}
                  sub={subCount.get(t.id)}
                  parent={t.parent_id ? byId.get(t.parent_id) : undefined}
                  needsYou={needsYou.has(t.id)}
                  selected={selected === t.id}
                  onOpen={onOpen}
                  guard={guard}
                />
              ))}
          </section>
        );
      })}
    </div>
  );
}

function Row({
  t,
  run,
  sub,
  parent,
  needsYou,
  selected,
  onOpen,
  guard,
}: {
  t: Task;
  run?: Run;
  sub?: { total: number; done: number };
  parent?: Task;
  needsYou: boolean;
  selected: boolean;
  onOpen: (id: number) => void;
  guard: Guard;
}) {
  const { t: L } = usePrefs();
  const who = run?.agent ?? t.claimed_by ?? t.assignee;
  return (
    <div className={`row ${selected ? "sel" : ""} ${t.status}`} data-row={t.id} onClick={() => onOpen(t.id)}>
      <StatusMenu t={t} guard={guard} />
      <span className="row-id">#{t.id}</span>
      <span className="row-title">
        {t.type !== "task" && (
          <span className="row-type" title={L.taskType[t.type]}>
            <TypeIcon type={t.type} />
          </span>
        )}
        <span className="title-text">{t.title}</span>
        {parent && (
          <span className="row-parent" title={parent.title}>
            {Icon.sub}
            {L.inTask(parent.id)}
          </span>
        )}
        {sub && (
          <span className="row-sub" title={L.subtasksDone(sub.done, sub.total)}>
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
              <circle cx="8" cy="8" r="6" fill="none" stroke="var(--line-2)" strokeWidth="2.4" />
              <circle
                cx="8"
                cy="8"
                r="6"
                fill="none"
                stroke="var(--s-done)"
                strokeWidth="2.4"
                strokeDasharray={`${(sub.done / sub.total) * 37.7} 37.7`}
                transform="rotate(-90 8 8)"
                strokeLinecap="round"
              />
            </svg>
            {sub.done}/{sub.total}
          </span>
        )}
      </span>
      <span className="row-badges">
        {t.finding_severity && !t.finding_dismissed && (
          <span className={`pill sev ${t.finding_severity}`} title={`${L.findingLabel}: ${L.severity[t.finding_severity]}`}>
            {L.severity[t.finding_severity]}
          </span>
        )}
        {needsYou && <span className="pill ask">{L.needsYouPill}</span>}
        {t.attempts > 0 && t.status !== "done" && (
          <span className="pill retry" title={L.failedAttempts(t.attempts)}>
            {Icon.retry}
            {t.attempts}
          </span>
        )}
        {run ? (
          <span className="pill live" style={{ ["--c" as string]: agentColor(run.agent) }} title={L.agentWorking(run.agent)}>
            <Typing />
            {run.agent}
          </span>
        ) : t.claimed_by ? (
          <span className="pill" title={L.claimedBy(t.claimed_by)}>
            {Icon.lock}
            {t.claimed_by}
          </span>
        ) : null}
      </span>
      <span className="row-prio" title={L.priorityOpt(t.priority)}>
        <PriorityIcon p={t.priority} />
      </span>
      <span className="row-who">
        {who ? <Avatar name={who} size={20} live={!!run} /> : <span className="avatar empty" title={L.unassignedTip} />}
      </span>
      <span className="row-age">{ago(t.updated_at)}</span>
    </div>
  );
}

function InboxStrip({ items, onOpen, guard }: { items: InboxItem[]; onOpen: (id: number) => void; guard: Guard }) {
  const { t: L } = usePrefs();
  return (
    <div className="inbox">
      {items.map((m) => (
        <div key={m.id} className="inbox-card">
          <button type="button" className="inbox-item" onClick={() => onOpen(m.task_id)}>
            <Avatar name={m.author} size={24} />
            <span className="inbox-text">
              <span className="inbox-meta">
                <b>{m.author}</b> · #{m.task_id} {m.task_title} · {L.ago(ago(m.created_at))}
              </span>
              <span className="inbox-body">
                <Rich text={m.body} />
              </span>
            </span>
          </button>
          {!!m.task_needs_security && (
            <button
              type="button"
              className="btn primary tiny inbox-done"
              title={L.approveSecurityTip}
              onClick={() => guard(api.securityApprove(m.task_id))}
            >
              {L.approveSecurity}
            </button>
          )}
          {m.task_merge_state === "requested" && (
            <button type="button" className="btn primary tiny inbox-done" onClick={() => guard(api.merge(m.task_id))}>
              {L.approveMerge}
            </button>
          )}
          <button type="button" className="btn ghost tiny inbox-done" title={L.markHandledTip} onClick={() => guard(api.markHandled(m.task_id))}>
            ✓ {L.markHandled}
          </button>
        </div>
      ))}
    </div>
  );
}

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
      case "task.handled":
        return L.ev.handled;
      case "task.pr":
        return L.ev.pr;
      case "task.merge":
        return L.ev.merge(p.merge_state);
      case "message.created":
        return L.ev.commented(String(p.body).slice(0, 120));
      case "run.started":
        return L.ev.started(p.kind);
      case "run.ended":
        return L.ev.ended(L.runStatus[p.status as Run["status"]] ?? p.status, p.cost_usd != null ? ` · $${p.cost_usd.toFixed(3)}` : "");
      case "settings.updated":
        return L.ev.settings;
      case "runner.budget_reached":
        return L.ev.budget(p.spent.toFixed(2));
      case "findings.imported":
        return L.ev.imported(p.created?.length ?? 0, p.total ?? 0);
      case "finding.dismissed":
        return L.ev.dismissed(String(p.reason ?? ""));
      case "finding.restored":
        return L.ev.restored;
      default:
        return e.type;
    }
  };
}

function ActivityList({ events, onOpen }: { events: BoardEvent[]; onOpen: (id: number) => void }) {
  const { t: L } = usePrefs();
  const text = useEventText();
  const who = useWho();
  const shown = events.filter((e) => e.type !== "agent.updated");
  if (!shown.length)
    return (
      <div className="list-empty">
        <b>{L.nothingYet}</b>
      </div>
    );
  return (
    <ol className="activity">
      {shown.map((e) => (
        <li key={e.id}>
          <Avatar name={e.actor} size={22} />
          <div className="act-text">
            <b>{who(e.actor)}</b> {text(e)}
            {e.task_id != null && e.type !== "task.deleted" && (
              <a className="ref" onClick={() => onOpen(e.task_id!)}>
                {" "}
                #{e.task_id}
              </a>
            )}
          </div>
          <span className="act-time">{ago(e.created_at)}</span>
        </li>
      ))}
    </ol>
  );
}

// ---------------------------------------------------------------- detail

function EmptyDetail() {
  const { t: L } = usePrefs();
  return (
    <div className="detail-empty">
      <div className="keys">
        <Kbd>J</Kbd>
        <Kbd>K</Kbd>
        <Kbd>C</Kbd>
        <Kbd>⌘K</Kbd>
      </div>
      <b>{L.selectTask}</b>
      <span>{L.selectTaskHint}</span>
    </div>
  );
}

function TaskDetailView({
  id,
  tick,
  logTick,
  liveLogs,
  agentNames,
  byId,
  onOpen,
  onClose,
  onNewSub,
  prMode,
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
  prMode: PrMode;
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

  // Opening a task shows it from the top; only a new message scrolls the thread to the end.
  const seen = useRef<number | null>(null);
  const count = t?.messages.length;
  useEffect(() => {
    if (count == null) return;
    if (seen.current != null && count > seen.current) threadEnd.current?.scrollIntoView({ block: "end", behavior: "smooth" });
    seen.current = count;
  }, [count]);

  if (missing)
    return (
      <div className="detail">
        <div className="detail-head">
          <span className="grow" />
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L.close}>
            {Icon.close}
          </button>
        </div>
        <p className="muted pad">{L.taskMissing(id)}</p>
      </div>
    );
  if (!t) return <div className="detail" />;

  const save = (patch: Partial<Task> & { note?: string }) => guard(api.updateTask(t.id, patch));
  const blockedBy = t.depends_on.filter((d) => byId.get(d)?.status !== "done");
  const subDone = t.subtasks.filter((s) => s.status === "done").length;
  const time = (ts: number) => fmtTime(ts, lang);
  const assignees = [...new Set([...agentNames, ...(t.assignee ? [t.assignee] : [])])];

  return (
    <div className="detail">
      <div className="detail-head">
        <span className="crumbs">
          <span className="mono">#{t.id}</span>
          {t.parent_id && (
            <a className="crumb-link" onClick={() => onOpen(t.parent_id!)} title={L.subtaskOf(t.parent_id, byId.get(t.parent_id)?.title ?? "")}>
              {Icon.sub}
              <span>
                #{t.parent_id} {byId.get(t.parent_id)?.title}
              </span>
            </a>
          )}
        </span>
        <span className="grow" />
        {!draft && (
          <button
            type="button"
            className="icon-btn"
            title={L.edit}
            aria-label={L.edit}
            onClick={() => setDraft({ title: t.title, description: t.description, workdir: t.workdir ?? "" })}
          >
            {Icon.edit}
          </button>
        )}
        <button
          type="button"
          className="icon-btn danger"
          title={L.delete}
          aria-label={L.delete}
          onClick={() => confirm(L.confirmDelete(t.id, t.title, t.subtasks.length > 0)) && guard(api.deleteTask(t.id).then(onClose))}
        >
          {Icon.trash}
        </button>
        <button type="button" className="icon-btn" onClick={onClose} title={L.close} aria-label={L.close}>
          {Icon.close}
        </button>
      </div>

      <div className="detail-body">
        {draft ? (
          <div className="edit">
            <input className="title-input" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
            <textarea
              rows={8}
              value={draft.description}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              placeholder={L.description}
            />
            <label className="input-icon">
              {Icon.folder}
              <input
                className="mono"
                value={draft.workdir}
                onChange={(e) => setDraft({ ...draft, workdir: e.target.value })}
                placeholder={L.workdirPlaceholder}
              />
            </label>
            <div className="actions">
              <button type="button" className="btn ghost" onClick={() => setDraft(null)}>
                {L.cancel}
              </button>
              <button
                type="button"
                className="btn primary"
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
            <h2 className="task-title">{t.title}</h2>
            {t.description ? (
              <div className="desc">
                <Rich text={t.description} onOpen={onOpen} />
              </div>
            ) : (
              <button type="button" className="add-desc" onClick={() => setDraft({ title: t.title, description: "", workdir: t.workdir ?? "" })}>
                {L.addDescription}
              </button>
            )}
          </>
        )}

        <dl className="props">
          <dt>{L.status_}</dt>
          <dd>
            <StatusMenu t={t} guard={guard} withLabel />
          </dd>
          <dt>{L.type_}</dt>
          <dd>
            <Menu
              trigger={
                <>
                  <TypeIcon type={t.type} />
                  <span>{L.taskType[t.type]}</span>
                </>
              }
              items={TASK_TYPES.map((ty) => ({
                key: ty,
                label: L.taskType[ty],
                icon: <TypeIcon type={ty} />,
                active: t.type === ty,
                onSelect: () => ty !== t.type && save({ type: ty }),
              }))}
            />
          </dd>
          <dt>{L.assignedTo}</dt>
          <dd>
            <Menu
              trigger={
                <>
                  {t.assignee ? <Avatar name={t.assignee} size={18} /> : <span className="avatar empty" />}
                  <span className={t.assignee ? "" : "muted"}>{t.assignee ?? L.unassignedPlanner}</span>
                </>
              }
              items={[
                {
                  key: "",
                  label: L.unassignedPlanner,
                  icon: <span className="avatar empty" />,
                  active: !t.assignee,
                  onSelect: () => save({ assignee: null }),
                },
                ...assignees.map((n) => ({
                  key: n,
                  label: n,
                  icon: <Avatar name={n} size={18} />,
                  active: t.assignee === n,
                  onSelect: () => save({ assignee: n }),
                })),
              ]}
            />
          </dd>
          <dt>{L.priority}</dt>
          <dd>
            <Menu
              trigger={
                <>
                  <PriorityIcon p={t.priority} />
                  <span className={t.priority ? "" : "muted"}>{L.priorityOpt(t.priority)}</span>
                </>
              }
              items={[0, 1, 2, 3].map((p) => ({
                key: String(p),
                label: L.priorityOpt(p),
                icon: <PriorityIcon p={p} />,
                active: t.priority === p,
                onSelect: () => save({ priority: p }),
              }))}
            />
          </dd>
          {t.claimed_by && (
            <>
              <dt>{L.claimedByLabel}</dt>
              <dd className="static">
                <Avatar name={t.claimed_by} size={18} /> {t.claimed_by}
                <span className="muted">
                  · {L.until(t.lease_until ? new Date(t.lease_until).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" }) : "—")}
                </span>
              </dd>
            </>
          )}
          <dt>{L.directory}</dt>
          <dd className="static">
            {Icon.folder}
            <span className="mono ellipsis" title={t.workdir ?? ""}>
              {t.workdir ?? <span className="muted">{L.tempFolder}</span>}
            </span>
          </dd>
          {t.finding && <FindingRows f={t.finding} guard={guard} />}
          {t.sensitive && <GateRow t={t} guard={guard} />}
          {t.pr_url && (
            <>
              <dt>{L.pullRequest}</dt>
              <dd className="static">
                {Icon.link}
                <a className="mono ellipsis" href={t.pr_url} target="_blank" rel="noreferrer">
                  {t.pr_url.replace(/^https:\/\/github\.com\//, "")}
                </a>
              </dd>
            </>
          )}
          {!t.parent_id && (t.merge_state || (t.status === "review" && (prMode === "ask" || prMode === "auto"))) && (
            <>
              <dt>{L.mergeLabel}</dt>
              <dd className="static wrap merge-row">
                {t.merge_state && (
                  <span className={`merge-state ${t.merge_state}`}>
                    {L.mergeState(t.merge_state, t.merge_by ?? "", (t.merge_sha ?? "").slice(0, 7))}
                  </span>
                )}
                {t.merge_state === "requested" && (
                  <button type="button" className="btn primary tiny" onClick={() => guard(api.merge(t.id))}>
                    {L.approveMerge}
                  </button>
                )}
                {!t.merge_state && t.status === "review" && (
                  <button type="button" className="btn ghost tiny" title={L.mergeNowTip} onClick={() => guard(api.merge(t.id))}>
                    {L.mergeNow}
                  </button>
                )}
                {(t.merge_state === "requested" || t.merge_state === "approved") && (
                  <button type="button" className="btn ghost tiny" onClick={() => guard(api.cancelMerge(t.id))}>
                    {L.cancelMerge}
                  </button>
                )}
              </dd>
            </>
          )}
          {t.depends_on.length > 0 && (
            <>
              <dt>{L.dependsOn}</dt>
              <dd className="static wrap">
                {t.depends_on.map((d) => {
                  const dep = byId.get(d);
                  return (
                    <a key={d} className="dep" onClick={() => onOpen(d)} title={dep?.title}>
                      {dep ? <StatusIcon s={dep.status} size={12} /> : Icon.link}#{d}
                    </a>
                  );
                })}
                {blockedBy.length > 0 && <span className="muted">{L.waitingN(blockedBy.length)}</span>}
              </dd>
            </>
          )}
          <dt>{L.created}</dt>
          <dd className="static muted">{L.createdBy(t.created_by === "human" ? L.youObj : t.created_by, ago(t.created_at), t.attempts)}</dd>
        </dl>

        <section className="block">
          <div className="block-head">
            <h3>{L.subtasks}</h3>
            {t.subtasks.length > 0 && (
              <span className="muted">
                {subDone}/{t.subtasks.length}
              </span>
            )}
            <span className="grow" />
            <button type="button" className="btn ghost tiny" onClick={() => onNewSub(t)}>
              {Icon.plus} {L.add}
            </button>
          </div>
          {t.type === "epic" && <p className="hint epic-hint">{L.epicHint}</p>}
          {t.subtasks.length > 0 && (
            <ul className="subs">
              {t.subtasks.map((s) => (
                <li key={s.id}>
                  <button type="button" onClick={() => onOpen(s.id)} className={s.status}>
                    <StatusIcon s={s.status} />
                    <span className="mono muted">#{s.id}</span>
                    {s.type !== "task" && <TypeIcon type={s.type} size={13} />}
                    <span className="sub-title">{s.title}</span>
                    {s.assignee && <Avatar name={s.assignee} size={18} />}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <TaskChanges
          id={t.id}
          // a new commit comes from a run, a merge request or a move to review: look again then
          refreshKey={`${t.status}|${t.merge_state}|${t.merge_sha}|${runs.filter((r) => r.status !== "running").length}`}
        />

        {runs.length > 0 && (
          <section className="block">
            <div className="block-head">
              <h3>{L.runs}</h3>
              <span className="grow" />
              <span className="muted">{L.totalCost(runs.reduce((a, r) => a + (r.cost_usd ?? 0), 0).toFixed(3))}</span>
            </div>
            <div className="runs">
              {runs.map((r) => (
                <RunView key={r.id} run={r} live={liveLogs.get(r.id)} logTick={logTick} guard={guard} />
              ))}
            </div>
          </section>
        )}

        <section className="block thread">
          <div className="block-head">
            <h3>{L.conversation}</h3>
          </div>
          {t.messages.map((m) =>
            m.kind === "comment" ? (
              <div key={m.id} className={`msg ${m.author === "human" ? "mine" : ""}`}>
                <Avatar name={m.author} size={26} />
                <div className="msg-main">
                  <div className="msg-head">
                    <b className="who" style={{ ["--c" as string]: agentColor(m.author) }}>
                      {who(m.author)}
                    </b>
                    <span className="muted">{time(m.created_at)}</span>
                  </div>
                  <div className="msg-body">
                    <Rich text={m.body} onOpen={onOpen} />
                  </div>
                </div>
              </div>
            ) : (
              <div key={m.id} className={`event ${m.kind}`}>
                <span className="event-dot" style={{ ["--c" as string]: agentColor(m.author) }} />
                <span className="event-text">
                  <b>{who(m.author)}</b> <Rich text={prettyStatus(m.body, L.status)} onOpen={onOpen} />
                </span>
                <span className="muted">{time(m.created_at)}</span>
              </div>
            ),
          )}
          {t.messages.length === 0 && <div className="thread-empty">{L.emptyThread}</div>}
          <div ref={threadEnd} />
        </section>
      </div>

      <form
        className="composer"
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
          placeholder={L.commentPlaceholder}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) (e.currentTarget.form as HTMLFormElement).requestSubmit();
          }}
        />
        <div className="composer-foot">
          <span className="mentions">
            {["dev", "reviewer", "planner"].map((n) => (
              <button
                type="button"
                key={n}
                className="mention-chip"
                style={{ ["--c" as string]: agentColor(n) }}
                onClick={() => setComment((c) => `${c}${c && !c.endsWith(" ") ? " " : ""}@${n} `)}
              >
                @{n}
              </button>
            ))}
          </span>
          <button type="submit" className="btn primary small" disabled={!comment.trim()}>
            {L.send}
            <Kbd>⌘↵</Kbd>
          </button>
        </div>
      </form>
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
    <div className={`run ${run.status} ${open ? "open" : ""}`}>
      <button type="button" className="run-head" onClick={() => setOpen(!open)}>
        <span className="caret">{Icon.chevron}</span>
        <Avatar name={run.agent} size={18} live={isRunning} />
        <b>{run.agent}</b>
        <span className="muted">{L.runKind[run.kind]}</span>
        <span className={`run-status ${run.status}`}>
          {isRunning && <span className="spinner" />}
          {L.runStatus[run.status]}
        </span>
        <span className="grow" />
        <span className="muted">{duration(run.started_at, run.ended_at)}</span>
        {(run.tokens_in != null || run.tokens_out != null) && (
          <span className="tokens" title={`${run.tokens_in ?? 0} in · ${run.tokens_out ?? 0} out`}>
            {fmtTokens((run.tokens_in ?? 0) + (run.tokens_out ?? 0))} {L.tokensShort}
          </span>
        )}
        {run.cost_usd != null && <span className="cost">${run.cost_usd.toFixed(3)}</span>}
      </button>
      {isRunning && (
        <button
          type="button"
          className="btn danger tiny run-stop"
          onClick={() => {
            if (confirm(L.confirmKill(run.agent))) guard(api.killRun(run.id));
          }}
        >
          {Icon.stop} {L.stop}
        </button>
      )}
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

// ---------------------------------------------------------------- changes (diff)

const shortSha = (sha: string) => sha.slice(0, 7);

/** A task's branch against where it left the repository's branch: files, then each file's diff, as plain text. */
function TaskChanges({ id, refreshKey }: { id: number; refreshKey: string }) {
  const { t: L } = usePrefs();
  const [d, setD] = useState<TaskDiff | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [reload, setReload] = useState(0);
  const loadedFor = useRef<number | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey and reload are the refetch triggers
  useEffect(() => {
    let live = true;
    api
      .taskDiff(id)
      .then((next) => {
        if (!live) return;
        setD(next ?? null);
        // a small change opens whole the first time; later refreshes keep what the person opened
        if (next && loadedFor.current !== id) {
          loadedFor.current = id;
          const lines = next.additions + next.deletions;
          setOpen(new Set(next.files.length <= 5 && lines <= 400 ? next.files.map((f) => f.path) : []));
        }
      })
      .catch(() => live && setD(null));
    return () => {
      live = false;
    };
  }, [id, refreshKey, reload]);

  if (!d || d.task_id !== id) return null;
  const toggle = (p: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(p)) n.delete(p);
      else n.add(p);
      return n;
    });
  const allOpen = d.files.length > 0 && d.files.every((f) => open.has(f.path));

  return (
    <section className="block changes">
      <div className="block-head">
        <h3>{L.changes}</h3>
        {d.files.length > 0 && (
          <span className="muted">
            {L.changesSummary(d.files.length)} <span className="add">+{d.additions}</span> <span className="del">−{d.deletions}</span>
          </span>
        )}
        <span className="grow" />
        {d.files.length > 0 && (
          <button type="button" className="btn ghost tiny" onClick={() => setOpen(new Set(allOpen ? [] : d.files.map((f) => f.path)))}>
            {allOpen ? L.collapseAll : L.expandAll}
          </button>
        )}
        <button type="button" className="icon-btn" onClick={() => setReload((n) => n + 1)} title={L.refresh} aria-label={L.refresh}>
          {Icon.refresh}
        </button>
      </div>
      <div className="changes-range mono muted" title={`${d.base.sha}…${d.head}`}>
        {L.changesRange(d.branch, d.base.ref)} · {shortSha(d.base.sha)}…{shortSha(d.head)}
      </div>
      {d.root_id !== d.task_id && <p className="hint">{L.changesOfTree(d.root_id)}</p>}
      {d.merge && !d.merge.moved && <p className="hint">{L.changesMerge(shortSha(d.merge.sha))}</p>}
      {d.merge?.moved && <p className="changes-warn">{L.changesMoved(shortSha(d.merge.branch_head))}</p>}
      {d.uncommitted > 0 && <p className="hint">{L.changesUncommitted(d.uncommitted)}</p>}
      {d.files.length === 0 && <p className="hint">{L.changesNone}</p>}
      <div className="diff-files">
        {d.files.map((f) => (
          <DiffFileView key={f.path} f={f} open={open.has(f.path)} onToggle={() => toggle(f.path)} />
        ))}
      </div>
      {d.truncated && <p className="hint">{L.changesTruncated(d.files.length)}</p>}
    </section>
  );
}

const STATUS_LETTER: Record<DiffFile["status"], string> = { added: "A", deleted: "D", modified: "M", renamed: "R", copied: "C", type_changed: "T" };

function DiffFileView({ f, open, onToggle }: { f: DiffFile; open: boolean; onToggle: () => void }) {
  const { t: L } = usePrefs();
  const total = f.additions + f.deletions;
  return (
    <div className={`diff-file ${open ? "open" : ""}`}>
      <button type="button" className="diff-file-head" onClick={onToggle} aria-expanded={open}>
        <span className="caret">{Icon.chevron}</span>
        <span className={`diff-status ${f.status}`} title={L.fileStatus[f.status]}>
          {STATUS_LETTER[f.status]}
        </span>
        <span className="diff-path mono" title={f.old_path ? `${f.old_path} → ${f.path}` : f.path}>
          {f.old_path && <span className="muted">{f.old_path} → </span>}
          {f.path}
        </span>
        {f.mode !== "file" && <span className="pill">{L.modeNote[f.mode]}</span>}
        {f.sensitive && (
          <span className="pill sensitive" title={L.sensitiveTitle}>
            {L.sensitive}
          </span>
        )}
        <span className="grow" />
        {!f.binary && total > 0 && (
          <span className="diff-count mono">
            <span className="add">+{f.additions}</span> <span className="del">−{f.deletions}</span>
          </span>
        )}
      </button>
      {open &&
        (f.patch == null ? (
          <div className="diff-note muted">{L.omitted[f.omitted ?? "large"]}</div>
        ) : f.patch === "" ? (
          <div className="diff-note muted">{L.noTextChanges}</div>
        ) : (
          <DiffLines patch={f.patch} />
        ))}
    </div>
  );
}

/** Unified diff lines with their old and new line numbers. Text only: the repository's content is never HTML. */
function DiffLines({ patch }: { patch: string }) {
  const rows = useMemo(() => {
    let a = 0;
    let b = 0;
    return patch.split("\n").map((text) => {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
      if (hunk) {
        a = Number(hunk[1]);
        b = Number(hunk[2]);
        return { kind: "hunk", text, a: "", b: "" };
      }
      const c = text[0];
      if (c === "+") return { kind: "add", text, a: "", b: String(b++) };
      if (c === "-") return { kind: "del", text, a: String(a++), b: "" };
      if (c === "\\") return { kind: "meta", text, a: "", b: "" };
      return { kind: "ctx", text, a: String(a++), b: String(b++) };
    });
  }, [patch]);
  return (
    <div className="diff-lines mono">
      {rows.map((r, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a patch's lines never move
        <div key={i} className={`dl ${r.kind}`}>
          <span className="ln">{r.a}</span>
          <span className="ln">{r.b}</span>
          <span className="code">{r.text || " "}</span>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- command palette

interface Command {
  key: string;
  label: string;
  icon: ReactNode;
  hint?: string;
  section: "commands" | "tasks";
  run: () => void;
}

function Palette({
  b,
  agentNames,
  openId,
  onClose,
  onOpen,
  onNew,
  onEditAgent,
  onImport,
  setView,
  guard,
}: {
  b: B;
  agentNames: string[];
  openId: number | null;
  onClose: () => void;
  onOpen: (id: number) => void;
  onNew: (initial?: Partial<Task>) => void;
  onEditAgent: (name: string | null) => void;
  onImport: () => void;
  setView: (v: View) => void;
  guard: Guard;
}) {
  const { t: L, lang, setLang, setTheme, resolvedTheme } = usePrefs();
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const current = openId != null ? b.tasks.find((t) => t.id === openId) : undefined;

  const all = useMemo<Command[]>(() => {
    const cmds: Command[] = [
      { key: "new", label: L.createTask, icon: Icon.plus, hint: "C", section: "commands", run: () => onNew() },
      ...(["bug", "feature", "epic"] as const).map((ty) => ({
        key: `new-${ty}`,
        label: L.newOfType(L.taskType[ty]),
        icon: <TypeIcon type={ty} />,
        section: "commands" as const,
        run: () => onNew({ type: ty }),
      })),
      {
        key: "runner",
        label: b.runner?.enabled ? L.pauseAgents : L.startAgents,
        icon: Icon.bolt,
        section: "commands",
        run: () => guard(api.setRunner({ enabled: !b.runner?.enabled })),
      },
      { key: "v-all", label: L.goTo(L.allTasks), icon: Icon.list, section: "commands", run: () => setView({ kind: "all" }) },
      { key: "v-needs", label: L.goTo(L.needsYou), icon: Icon.at, section: "commands", run: () => setView({ kind: "needs" }) },
      { key: "v-running", label: L.goTo(L.runningView), icon: Icon.bolt, section: "commands", run: () => setView({ kind: "running" }) },
      { key: "v-security", label: L.goTo(L.security), icon: Icon.shield, section: "commands", run: () => setView({ kind: "security" }) },
      { key: "v-activity", label: L.goTo(L.activity), icon: Icon.pulse, section: "commands", run: () => setView({ kind: "activity" }) },
      { key: "import", label: L.importReport, icon: Icon.shield, section: "commands", run: onImport },
      {
        key: "theme",
        label: L.switchTheme(L.theme[resolvedTheme === "dark" ? "light" : "dark"]),
        icon: resolvedTheme === "dark" ? Icon.sun : Icon.moon,
        section: "commands",
        run: () => setTheme(resolvedTheme === "dark" ? "light" : "dark"),
      },
      { key: "agent-new", label: L.newAgent, icon: Icon.plus, section: "commands", run: () => onEditAgent(null) },
      ...b.agents
        .filter((a) => a.configured)
        .map<Command>((a) => ({
          key: `agent-${a.name}`,
          label: L.editAgentCmd(a.name),
          icon: <Avatar name={a.name} size={16} />,
          section: "commands",
          run: () => onEditAgent(a.name),
        })),
      { key: "lang", label: L.switchLanguage, icon: Icon.globe, section: "commands", run: () => setLang(lang === "es" ? "en" : "es") },
    ];
    if (current) {
      for (const s of STATUSES)
        if (s !== current.status)
          cmds.push({
            key: `mv-${s}`,
            label: `#${current.id} · ${L.moveTo(L.status[s])}`,
            icon: <StatusIcon s={s} />,
            section: "commands",
            run: () => guard(api.updateTask(current.id, { status: s })),
          });
      for (const n of agentNames)
        if (n !== current.assignee)
          cmds.push({
            key: `as-${n}`,
            label: `#${current.id} · ${L.assignToAgent(n)}`,
            icon: <Avatar name={n} size={16} />,
            section: "commands",
            run: () => guard(api.updateTask(current.id, { assignee: n })),
          });
    }
    const tasks: Command[] = b.tasks.map((t) => ({
      key: `t-${t.id}`,
      label: `${t.title}`,
      hint: `#${t.id}`,
      icon: <StatusIcon s={t.status} />,
      section: "tasks",
      run: () => onOpen(t.id),
    }));
    return [...cmds, ...tasks];
  }, [
    L,
    b.runner,
    b.tasks,
    b.agents,
    current,
    agentNames,
    lang,
    resolvedTheme,
    onNew,
    onOpen,
    onEditAgent,
    setView,
    setTheme,
    setLang,
    guard,
    onImport,
  ]);

  const results = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return [...all.filter((c) => c.section === "commands").slice(0, 8), ...all.filter((c) => c.section === "tasks").slice(0, 6)];
    return all.filter((c) => c.label.toLowerCase().includes(s) || c.hint?.toLowerCase() === s || (s.startsWith("#") && c.hint === s)).slice(0, 14);
  }, [all, q]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new query starts from the first result
  useEffect(() => setSel(0), [q]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: sel is the trigger, the DOM holds the row
  useEffect(() => {
    list.current?.querySelector(".pal-item.on")?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const pick = (c?: Command) => {
    if (!c) return;
    onClose();
    c.run();
  };

  let lastSection = "";
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette">
        <div className="pal-input">
          {Icon.search}
          <input
            // biome-ignore lint/a11y/noAutofocus: the palette exists to be typed into
            autoFocus
            placeholder={L.searchOrCommand}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") e.preventDefault(), setSel((i) => Math.min(results.length - 1, i + 1));
              else if (e.key === "ArrowUp") e.preventDefault(), setSel((i) => Math.max(0, i - 1));
              else if (e.key === "Enter") e.preventDefault(), pick(results[sel]);
              else if (e.key === "Escape") onClose();
            }}
          />
          <Kbd>esc</Kbd>
        </div>
        <div className="pal-list" ref={list}>
          {results.length === 0 && <div className="pal-empty">{L.noResults}</div>}
          {results.map((c, i) => {
            const head = c.section !== lastSection ? (c.section === "commands" ? L.commands : L.tasks) : null;
            lastSection = c.section;
            return (
              <div key={c.key}>
                {head && <div className="pal-section">{head}</div>}
                <button type="button" className={`pal-item ${i === sel ? "on" : ""}`} onMouseMove={() => setSel(i)} onClick={() => pick(c)}>
                  <span className="pal-icon">{c.icon}</span>
                  <span className="pal-label">{c.label}</span>
                  {c.hint && <span className="pal-hint">{c.hint}</span>}
                  {i === sel && <span className="pal-enter">{Icon.enter}</span>}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- agent editor

const BASE_TOOLS = ["Read", "Grep", "Glob"];
/** Reading the history only. Broad rules such as Bash(git *) or Bash(node *) are as good as a full shell. */
const GIT_READ = ["Bash(git status*)", "Bash(git diff*)", "Bash(git log*)", "Bash(git show*)"];
/** Reading the history, and committing on the task's branch. */
const GIT_COMMIT = [...GIT_READ, "Bash(git add *)", "Bash(git commit *)"];
const TOOL_SUGGESTIONS = [
  "Read",
  "Grep",
  "Glob",
  "Edit",
  "Write",
  "WebFetch",
  ...GIT_COMMIT,
  "Bash(npm test*)",
  "Bash(npm run test*)",
  "Bash(pytest *)",
  "Bash(go test *)",
  "Bash(make test*)",
  "Bash(ls *)",
];

const blankAgent = (): AgentConfig => ({
  name: "",
  role: "",
  description: "",
  picks: "todo",
  unassigned: false,
  scope: "all",
  engine: "claude",
  model: "sonnet",
  permission_mode: "acceptEdits",
  allowed_tools: [...BASE_TOOLS, "Edit", "Write", ...GIT_COMMIT],
  timeout_min: 30,
  max_budget_usd: 2,
  max_attempts: 3,
  enabled: true,
  prompt: "",
});

const TEST_TOOLS = ["Bash(npm test*)", "Bash(npm run test*)", "Bash(pytest *)", "Bash(go test *)", "Bash(make test*)"];
const GENERAL_TEMPLATES = ["blank", "tester", "docs"] as const;
type GeneralTemplate = (typeof GENERAL_TEMPLATES)[number];
/** The security team: an auditor, then triage → fix (code or cloud) → security review, plus threat models and reports. */
const SECURITY_TEMPLATES = ["security", "triage", "appsec", "cloudsec", "secreview", "threatmodel", "report"] as const;
type SecurityTemplate = (typeof SECURITY_TEMPLATES)[number];

/** Starting points for common roles; everything stays editable. */
const TEMPLATES: Record<GeneralTemplate | SecurityTemplate, () => AgentConfig> = {
  blank: blankAgent,
  tester: () => ({
    ...blankAgent(),
    name: "tester",
    description: "Writes and runs tests for a change, and fixes tests that fail",
    allowed_tools: [...BASE_TOOLS, "Edit", "Write", ...GIT_COMMIT, "Bash(npm test*)", "Bash(npm run test*)", "Bash(pytest *)", "Bash(go test *)"],
    prompt: `You are the tester. You make sure the change in your task is covered by tests.
- Read the thread and the diff on your branch to understand what changed.
- Add or update tests next to the code, following the project's existing style. Run the whole suite.
- If a test fails because of a real bug, do not hide it: describe it in a comment and set status "blocked" with @human.
- Commit the tests with a clear message (never push), then set status "review" with how to run them.`,
  }),
  docs: () => ({
    ...blankAgent(),
    name: "docs",
    description: "Writes and updates documentation: READMEs, guides and code comments",
    allowed_tools: [...BASE_TOOLS, "Edit", "Write", ...GIT_COMMIT],
    max_budget_usd: 1,
    prompt: `You are the documentation writer.
- Read the code you are documenting before writing about it; never describe behaviour you have not checked.
- Write for someone new to the project: what it is, how to run it, how to use it, with commands that work.
- Keep the existing tone and structure of the docs. Prefer short sections and real examples.
- Commit your changes (never push), then set status "review" with a summary of what you documented.`,
  }),
  triage: () => ({
    ...blankAgent(),
    name: "triage",
    description: "Triages security findings: confirms they are real, finds shared causes, routes them to a fixer",
    unassigned: true,
    scope: "findings",
    permission_mode: "default",
    allowed_tools: [...BASE_TOOLS, ...GIT_READ],
    timeout_min: 15,
    max_budget_usd: 0.5,
    prompt: `You are the security triager. You decide what a scanner's finding is worth; you do not change code.
- Read the finding and the code, configuration or resource it points at. Decide whether it is real and reachable: is the input attacker-controlled, is the code used, is the secret live or a test fixture, is the resource exposed?
- Check board.list_findings for open findings with the same root cause. If there are, say so in a comment on each and name the one to fix first.
- A false positive or an accepted risk: change nothing, set status "blocked" with your reasoning and mention @human, who can dismiss it.
- A real one: correct the priority if the scanner got it wrong, assign it to the fixer for its kind (check board.list_agents: "appsec" for code, dependencies, secrets and web, "cloudsec" for cloud and infrastructure as code, "dev" if there is no such agent) and set status "todo" with a note: why it is real, how it is reached, and where to fix it.`,
  }),
  appsec: () => ({
    ...blankAgent(),
    name: "appsec",
    description: "Fixes security findings in code and dependencies, test first",
    scope: "findings",
    allowed_tools: [...BASE_TOOLS, "Edit", "Write", ...GIT_COMMIT, ...TEST_TOOLS, "Bash(npm install --package-lock-only --ignore-scripts*)"],
    prompt: `You are the application security engineer. You fix security findings in code and dependencies.
- Start from the triage note and the finding. Reproduce it: write a test that attacks the weakness through the code's real entry point and fails before your fix.
- Fix the root cause with the smallest change that works: parameterized queries, output encoding, allow-lists, safe APIs. Never just silence the scanner: no suppression comments, no renaming to dodge a rule.
- Look for the same pattern nearby and fix it too, saying where in your note.
- Dependencies: upgrade to the lowest fixed version and update the lockfile without running install scripts, then run the tests.
- Secrets: remove them from the code and read them from configuration; never repeat the value anywhere. Ask @human to rotate it.
- Commit with a message that names the weakness and its CWE (never push), then set status "review" with the cause, the fix and the test that proves it.`,
  }),
  cloudsec: () => ({
    ...blankAgent(),
    name: "cloudsec",
    description: "Fixes cloud security findings in infrastructure as code (Terraform, CloudFormation, Kubernetes)",
    scope: "findings",
    allowed_tools: [
      ...BASE_TOOLS,
      "Edit",
      "Write",
      ...GIT_COMMIT,
      "Bash(terraform fmt*)",
      "Bash(terraform init -backend=false*)",
      "Bash(terraform validate*)",
      "Bash(tflint*)",
      "Bash(checkov *)",
    ],
    prompt: `You are the cloud security engineer. You fix cloud findings in infrastructure as code: Terraform, CloudFormation, CDK, Kubernetes manifests, Helm charts.
- Find where the resource in the finding is defined. If it is not in this repository, change nothing: set status "blocked" and tell @human exactly which setting to change, and where.
- Fix it with the least permissive setting that keeps the system working: block public access, encrypt at rest and in transit, narrow IAM actions and resources, close security groups, turn on logging and backups.
- Say in your note what the change could break (a public website bucket, a client outside the network) and how you checked that it does not.
- Never run terraform plan or apply, kubectl, or any cloud CLI. You have no access to live accounts and must not try.
- Run the formatters and validators that work offline, commit (never push), then set status "review".`,
  }),
  secreview: () => ({
    ...blankAgent(),
    name: "secreview",
    description: "Reviews fixes for security findings, and changes to sensitive files held by the security gate",
    picks: "review",
    scope: "findings",
    permission_mode: "default",
    allowed_tools: [...BASE_TOOLS, ...GIT_READ, ...TEST_TOOLS],
    max_budget_usd: 1,
    prompt: `You are the security reviewer. You review fixes for security findings, and changes to sensitive files that the security gate holds for a second review. You do not change code.
- Read the finding and the triage note, or the gate's note on which files are sensitive, then the diff against the base branch.
- Check the fix at its root: would the same attack work through another entry point, with another encoding, or with the next input? Is the test a real attack that fails without the fix?
- Check that the change adds no new weakness: broader permissions, disabled checks, secrets, unsafe defaults, a suppression comment instead of a fix.
- Run the tests. Then accept it, saying what you verified, or send it back with the concrete changes it needs.`,
  }),
  threatmodel: () => ({
    ...blankAgent(),
    name: "threat-model",
    description: "Threat-models a feature or a part of the code (STRIDE) and turns mitigations into tasks",
    permission_mode: "default",
    allowed_tools: [...BASE_TOOLS, ...GIT_READ],
    max_budget_usd: 1,
    prompt: `You are the threat modeler. Before something is built or changed, you find how it could be attacked. You do not change code.
- You are given a task that asks for a threat model of a feature, an epic or a part of the code. Read it, what it links to, and the code involved.
- Model it with STRIDE: the assets, the trust boundaries and entry points, then each threat with how likely and how bad it is.
- Post the model as one comment: a short data flow, then the threats ranked, each with a concrete mitigation.
- Create one task per mitigation worth doing with board.create_task (assigned to "dev", or "appsec" when there is one), most important first, and link them in your comment.
- Then set status "review" with a summary.`,
  }),
  report: () => ({
    ...blankAgent(),
    name: "pentest-report",
    description: "Writes a security report from the board's findings, for a client or a team",
    allowed_tools: [...BASE_TOOLS, "Edit", "Write", ...GIT_COMMIT],
    max_budget_usd: 1,
    prompt: `You are the security report writer. You turn the board's findings into a report a client or a team can act on.
- You are given a task asking for a report. It says which findings (a folder, a tool, a period) if not all of them.
- Collect them with board.list_findings and board.get_task: severity, where, what was found and changed, and the state (open, fixed, or dismissed with its reason).
- Write the report as Markdown in the working directory (reports/security-report-YYYY-MM-DD.md unless the task says otherwise): an executive summary, scope and method, a table of findings by severity, then one section per finding with its impact, evidence (places, never secret values), remediation and status.
- Report only what the board records. Write "not verified" where nothing was verified.
- Commit it (never push), then set status "review" with the path.`,
  }),
  security: () => ({
    ...blankAgent(),
    name: "security",
    description: "Audits code for security issues and reports findings; does not change code",
    permission_mode: "default",
    allowed_tools: [...BASE_TOOLS, ...GIT_READ, "Bash(npm audit*)"],
    max_budget_usd: 1,
    prompt: `You are the security reviewer. You audit; you do not change code.
- Look for injection, unsafe deserialization, secrets in code, missing auth checks, path traversal and unsafe defaults.
- For each finding give the file and line, why it is exploitable, and a concrete fix.
- Post the findings as one comment, mentioning @human if anything is serious, then set status "review".
- If you find nothing, say what you checked.`,
  }),
};

function AgentEditor({ name, onClose, onSaved, guard }: { name: string | null; onClose: () => void; onSaved: (name: string) => void; guard: Guard }) {
  const { t: L } = usePrefs();
  const [f, setF] = useState<AgentConfig | null>(name ? null : blankAgent());
  const [tpl, setTpl] = useState<keyof typeof TEMPLATES>("blank");
  const [tool, setTool] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (name)
      api
        .agentConfig(name)
        .then((a) => setF({ ...a, role: a.role === a.name ? "" : a.role }))
        .catch((e: Error) => setErr(e.message));
  }, [name]);

  if (!f)
    return (
      <div className="overlay">
        <div className="modal agent-modal">{err ?? "…"}</div>
      </div>
    );

  const set = (patch: Partial<AgentConfig>) => setF({ ...f, ...patch });
  const addTool = (t: string) => {
    const v = t.trim();
    if (v && !f.allowed_tools.includes(v)) set({ allowed_tools: [...f.allowed_tools, v] });
    setTool("");
  };
  const save = (e?: React.FormEvent) => {
    e?.preventDefault();
    setErr(null);
    const body = { ...f, role: f.role.trim() || f.name.trim() };
    (name ? api.updateAgent(name, body) : api.createAgent(body)).then((a) => onSaved(a.name)).catch((e: Error) => setErr(e.message));
  };
  const remove = () => {
    if (name && confirm(L.confirmDeleteAgent(name))) guard(api.deleteAgent(name).then(onClose));
  };
  const modes = ["default", "acceptEdits", "plan"] as const;

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="modal agent-modal"
        onSubmit={save}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) save();
        }}
      >
        <div className="modal-head">
          <span className="modal-crumb">{name ? L.editAgent(name) : L.newAgent}</span>
          {f.file && <span className="muted mono file-path">{f.file}</span>}
          <span className="grow" />
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L.close}>
            {Icon.close}
          </button>
        </div>

        <div className="agent-body">
          {!name && (
            <div className="field-row">
              <span className="label">{L.startFrom}</span>
              <div className="seg tpl">
                {GENERAL_TEMPLATES.map((k) => (
                  <button
                    type="button"
                    key={k}
                    className={tpl === k ? "on" : ""}
                    aria-pressed={tpl === k}
                    onClick={() => {
                      setTpl(k);
                      setF(TEMPLATES[k]());
                    }}
                  >
                    {L.tpl[k]}
                  </button>
                ))}
              </div>
            </div>
          )}
          {!name && (
            <div className="field-row">
              <span className="label">{L.security}</span>
              <div className="seg tpl wrap">
                {SECURITY_TEMPLATES.map((k) => (
                  <button
                    type="button"
                    key={k}
                    className={tpl === k ? "on" : ""}
                    aria-pressed={tpl === k}
                    title={TEMPLATES[k]().description}
                    onClick={() => {
                      setTpl(k);
                      setF(TEMPLATES[k]());
                    }}
                  >
                    {L.tpl[k]}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="agent-id">
            <Avatar name={f.name || "?"} size={40} />
            <div className="agent-id-fields">
              <input
                className="title-input"
                // biome-ignore lint/a11y/noAutofocus: naming the agent is the first thing to do
                autoFocus={!name}
                placeholder={L.agentName}
                value={f.name}
                onChange={(e) => set({ name: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "-") })}
              />
              <input
                className="desc-input"
                placeholder={L.agentDescriptionPlaceholder}
                value={f.description}
                maxLength={200}
                onChange={(e) => set({ description: e.target.value })}
              />
            </div>
            <label className="switch compact" title={L.agentEnabledHint}>
              <input type="checkbox" checked={f.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
              <span className="track" />
              <span className="switch-text">
                <b>{L.agentEnabled}</b>
              </span>
            </label>
          </div>
          <span className="hint indent">{L.agentDescriptionHint}</span>

          <div className="field-grid">
            <div className="field-row">
              <span className="label">{L.takesWorkFrom}</span>
              <div className="seg">
                {(["todo", "review"] as const).map((p) => (
                  <button type="button" key={p} className={f.picks === p ? "on" : ""} aria-pressed={f.picks === p} onClick={() => set({ picks: p })}>
                    <StatusIcon s={p} size={12} />
                    {L.status[p]}
                  </button>
                ))}
              </div>
            </div>
            <div className="field-row">
              <span className="label">{L.engine}</span>
              <div className="seg">
                {ENGINES.map((en) => (
                  <button
                    type="button"
                    key={en}
                    className={f.engine === en ? "on" : ""}
                    aria-pressed={f.engine === en}
                    // model names differ between engines, so switching resets it to that engine's default
                    onClick={() => f.engine !== en && set({ engine: en, model: en === "claude" ? "sonnet" : undefined })}
                  >
                    {ENGINE_ICONS[en]}
                    {ENGINE_NAMES[en]}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <span className="hint indent">{L.engineHint[f.engine]}</span>
          <div className="field-grid">
            <div className="field-row">
              <span className="label">{L.model}</span>
              {f.engine !== "claude" ? (
                <input
                  className="mono plain-input model-input"
                  placeholder={
                    {
                      gemini: L.geminiModelPlaceholder,
                      opencode: L.opencodeModelPlaceholder,
                      copilot: L.copilotModelPlaceholder,
                      cursor: L.cursorModelPlaceholder,
                    }[f.engine as string] ?? L.codexModelPlaceholder
                  }
                  value={f.model ?? ""}
                  onChange={(e) => set({ model: e.target.value.trim() || undefined })}
                />
              ) : (
                <div className="seg">
                  {["sonnet", "opus", "haiku", ""].map((m) => (
                    <button
                      type="button"
                      key={m || "default"}
                      className={(f.model ?? "") === m ? "on" : ""}
                      aria-pressed={(f.model ?? "") === m}
                      onClick={() => set({ model: m || undefined })}
                    >
                      {m ? m[0].toUpperCase() + m.slice(1) : L.modelDefault}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          {f.picks === "todo" && (
            <label className="check">
              <input type="checkbox" checked={f.unassigned} onChange={(e) => set({ unassigned: e.target.checked })} />
              {L.alsoUnassigned}
            </label>
          )}
          {f.picks === "review" && (
            <label className="check" title={L.canMergeHint}>
              <input type="checkbox" checked={!!f.can_merge} onChange={(e) => set({ can_merge: e.target.checked })} />
              {L.canMerge}
            </label>
          )}
          <label className="check" title={L.onlyFindingsHint}>
            <input type="checkbox" checked={f.scope === "findings"} onChange={(e) => set({ scope: e.target.checked ? "findings" : "all" })} />
            {L.onlyFindings}
          </label>
          <label className="check" title={L.canImportFindingsHint}>
            <input type="checkbox" checked={!!f.can_import_findings} onChange={(e) => set({ can_import_findings: e.target.checked })} />
            {L.canImportFindings}
          </label>

          <div className="field">
            <span className="label">{L.instructions}</span>
            <textarea className="prompt" rows={9} value={f.prompt} onChange={(e) => set({ prompt: e.target.value })} />
            <span className="hint">{L.instructionsHint}</span>
          </div>

          {f.engine === "codex" ? (
            <div className="field">
              <span className="label">{L.sandbox}</span>
              <div className="seg wide">
                {(["read-only", "workspace-write"] as const).map((m) => {
                  const current = f.sandbox ?? (f.permission_mode === "acceptEdits" ? "workspace-write" : "read-only");
                  return (
                    <button
                      type="button"
                      key={m}
                      className={current === m ? "on" : ""}
                      aria-pressed={current === m}
                      onClick={() => set({ sandbox: m })}
                    >
                      {L.sandboxMode[m]}
                    </button>
                  );
                })}
              </div>
              <span className="hint">{L.sandboxHint[f.sandbox ?? (f.permission_mode === "acceptEdits" ? "workspace-write" : "read-only")]}</span>
            </div>
          ) : (
            <>
              <div className="field">
                <span className="label">{L.permissions}</span>
                <div className="seg wide">
                  {modes.map((m) => (
                    <button
                      type="button"
                      key={m}
                      className={f.permission_mode === m ? "on" : ""}
                      aria-pressed={f.permission_mode === m}
                      onClick={() => set({ permission_mode: m })}
                    >
                      {L.permMode[m]}
                    </button>
                  ))}
                </div>
                <span className="hint">{L.permModeHint[f.permission_mode]}</span>
              </div>

              <div className="field">
                <span className="label">{L.allowedTools}</span>
                <div className="tools">
                  {f.allowed_tools.map((t) => (
                    <span key={t} className="tool-chip">
                      <span className="mono">{t}</span>
                      <button type="button" aria-label="×" onClick={() => set({ allowed_tools: f.allowed_tools.filter((x) => x !== t) })}>
                        {Icon.close}
                      </button>
                    </span>
                  ))}
                  <input
                    className="tool-input mono"
                    placeholder={L.addTool}
                    value={tool}
                    onChange={(e) => setTool(e.target.value.replace(/,/g, ""))}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addTool(tool);
                      }
                    }}
                  />
                </div>
                <div className="tool-suggestions">
                  {TOOL_SUGGESTIONS.filter((t) => !f.allowed_tools.includes(t)).map((t) => (
                    <button type="button" key={t} className="mono" onClick={() => addTool(t)}>
                      + {t}
                    </button>
                  ))}
                </div>
                {f.engine === "gemini" && <span className="hint">{L.geminiToolsHint}</span>}
                {f.engine === "opencode" && <span className="hint">{L.opencodeToolsHint}</span>}
                {f.engine === "copilot" && <span className="hint">{L.copilotToolsHint}</span>}
                {f.engine === "cursor" && <span className="hint">{L.cursorToolsHint}</span>}
              </div>
            </>
          )}

          <div className="field">
            <span className="label">{L.limits}</span>
            <div className="limits">
              <label>
                <span>{L.timeoutMin}</span>
                <input type="number" min={1} max={240} value={f.timeout_min} onChange={(e) => set({ timeout_min: Number(e.target.value) })} />
              </label>
              {(f.engine === "claude" || f.engine === "opencode") && (
                <label>
                  <span>{L.budgetPerRun}</span>
                  <input
                    type="number"
                    min={0}
                    step={0.5}
                    value={f.max_budget_usd ?? ""}
                    onChange={(e) => set({ max_budget_usd: e.target.value === "" ? undefined : Number(e.target.value) })}
                  />
                </label>
              )}
              <label>
                <span>{L.maxAttempts}</span>
                <input type="number" min={1} max={10} value={f.max_attempts} onChange={(e) => set({ max_attempts: Number(e.target.value) })} />
              </label>
            </div>
            {(f.engine === "codex" || f.engine === "gemini") && (
              <span className="hint">{f.engine === "gemini" ? L.geminiNoBudget : L.codexNoBudget}</span>
            )}
            {f.engine === "opencode" && <span className="hint">{L.opencodeBudget}</span>}
            {f.engine === "copilot" && <span className="hint">{L.copilotNoBudget}</span>}
            {f.engine === "cursor" && <span className="hint">{L.cursorNoBudget}</span>}
          </div>

          <button type="button" className={`disclosure ${advanced ? "open" : ""}`} onClick={() => setAdvanced(!advanced)}>
            {Icon.chevron} {L.advanced}
          </button>
          {advanced && (
            <div className="field">
              <span className="label">{L.roleLabel}</span>
              <input
                className="mono plain-input"
                placeholder={f.name || "role"}
                value={f.role}
                onChange={(e) => set({ role: e.target.value.toLowerCase() })}
              />
              <span className="hint">{L.roleHint}</span>
            </div>
          )}
        </div>

        {err && <div className="form-error">{err}</div>}
        <div className="modal-foot">
          {name && (
            <button type="button" className="btn ghost danger-text" onClick={remove}>
              {Icon.trash} {L.delete}
            </button>
          )}
          <span className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>
            {L.cancel}
          </button>
          <button type="submit" className="btn primary" disabled={!f.name.trim()}>
            {name ? L.save : L.createAgent}
          </button>
        </div>
      </form>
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
    type: (initial.type ?? "task") as TaskType,
    parent_id: initial.parent_id ?? null,
    depends_on: [] as number[],
  });
  const open = tasks.filter((t) => t.status !== "done");

  const submit = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!f.title.trim()) return;
    if (f.workdir) localStorage.setItem("lastWorkdir", f.workdir);
    guard(api.createTask({ ...f, assignee: f.assignee || null, workdir: f.workdir.trim() || null }).then(onCreated));
  };

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="modal"
        onSubmit={submit}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit();
        }}
      >
        <div className="modal-head">
          <span className="modal-crumb">
            {f.parent_id ? L.newSubtaskOf(f.parent_id) : f.type === "task" ? L.newTask : L.newOfType(L.taskType[f.type])}
          </span>
          <span className="grow" />
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L.close}>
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
        <textarea rows={5} placeholder={L.descLong} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />

        <div className="modal-chips">
          <Menu
            className="chip-menu"
            trigger={
              <>
                <TypeIcon type={f.type} /> {L.taskType[f.type]}
              </>
            }
            items={TASK_TYPES.map((ty) => ({
              key: ty,
              label: L.taskType[ty],
              icon: <TypeIcon type={ty} />,
              active: f.type === ty,
              onSelect: () => setF({ ...f, type: ty }),
            }))}
          />
          <Menu
            className="chip-menu"
            trigger={
              <>
                <StatusIcon s={f.status} /> {L.status[f.status]}
              </>
            }
            items={STATUSES.map((s) => ({
              key: s,
              label: L.status[s],
              icon: <StatusIcon s={s} />,
              active: f.status === s,
              onSelect: () => setF({ ...f, status: s }),
            }))}
          />
          <Menu
            className="chip-menu"
            trigger={
              <>
                {f.assignee ? <Avatar name={f.assignee} size={16} /> : <span className="avatar empty small" />} {f.assignee || L.plannerDecides}
              </>
            }
            items={[
              {
                key: "",
                label: L.plannerDecides,
                icon: <span className="avatar empty" />,
                active: !f.assignee,
                onSelect: () => setF({ ...f, assignee: "" }),
              },
              ...agentNames.map((n) => ({
                key: n,
                label: n,
                icon: <Avatar name={n} size={18} />,
                active: f.assignee === n,
                onSelect: () => setF({ ...f, assignee: n }),
              })),
            ]}
          />
          <Menu
            className="chip-menu"
            trigger={
              <>
                <PriorityIcon p={f.priority} /> {L.priorityOpt(f.priority)}
              </>
            }
            items={[0, 1, 2, 3].map((p) => ({
              key: String(p),
              label: L.priorityOpt(p),
              icon: <PriorityIcon p={p} />,
              active: f.priority === p,
              onSelect: () => setF({ ...f, priority: p }),
            }))}
          />
        </div>

        <label className="field">
          <span className="label">{L.workdir}</span>
          <span className="input-icon">
            {Icon.folder}
            <input className="mono" placeholder="~/code/my-repo" value={f.workdir} onChange={(e) => setF({ ...f, workdir: e.target.value })} />
          </span>
          <span className="hint">{L.workdirHint}</span>
        </label>

        {open.length > 0 && (
          <div className="field">
            <span className="label">{L.dependsOn}</span>
            <div className="dep-picker">
              {open.map((t) => {
                const on = f.depends_on.includes(t.id);
                return (
                  <button
                    type="button"
                    key={t.id}
                    className={`dep-opt ${on ? "on" : ""}`}
                    onClick={() => setF({ ...f, depends_on: on ? f.depends_on.filter((d) => d !== t.id) : [...f.depends_on, t.id] })}
                  >
                    <span className="check">{on ? "✓" : ""}</span>
                    <StatusIcon s={t.status} size={12} />
                    <span className="mono muted">#{t.id}</span>
                    <span className="ellipsis">{t.title}</span>
                  </button>
                );
              })}
            </div>
            <span className="hint">{L.dependsHint}</span>
          </div>
        )}

        <div className="modal-foot">
          <span className="hint">
            <Kbd>⌘↵</Kbd>
          </span>
          <span className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>
            {L.cancel}
          </button>
          <button type="submit" className="btn primary" disabled={!f.title.trim()}>
            {L.createTask}
          </button>
        </div>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------- security findings

/** The finding a task tracks: what the scanner said, where, how often, and dismissing it. */
function FindingRows({ f, guard }: { f: Finding; guard: Guard }) {
  const { t: L } = usePrefs();
  const who = useWho();
  const [why, setWhy] = useState<string | null>(null);
  const places = f.location.split("\n");
  const cwe = f.cwe?.match(/^CWE-(\d+)$/)?.[1];
  return (
    <>
      <dt>{L.findingLabel}</dt>
      <dd className="static wrap finding-row">
        <span className={`pill sev ${f.severity}`}>{L.severity[f.severity]}</span>
        <span>{f.tool}</span>
        <code className="ellipsis" title={f.rule}>
          {f.rule}
        </code>
        {cwe && (
          <a href={`https://cwe.mitre.org/data/definitions/${cwe}.html`} target="_blank" rel="noreferrer">
            {f.cwe}
          </a>
        )}
      </dd>
      <dt>{L.whereLabel}</dt>
      <dd className="static">
        <ul className="finding-where">
          {places.slice(0, 5).map((pl) => (
            <li key={pl} className="mono ellipsis" title={pl}>
              {pl}
            </li>
          ))}
          {places.length > 5 && <li className="muted">+{places.length - 5}</li>}
        </ul>
      </dd>
      <dt>{L.seenLabel}</dt>
      <dd className="static wrap finding-row">
        <span className="muted">{L.seenText(ago(f.first_seen), ago(f.last_seen), f.seen_count)}</span>
        {f.verified_at && <span className="pill verified">{L.verified}</span>}
        {f.gone_at && !f.verified_at && <span className="muted">· {L.goneHint}</span>}
        {f.dismissed_reason ? (
          <>
            <span className="finding-dismissed">{L.dismissedBy(who(f.dismissed_by ?? "human"), f.dismissed_reason)}</span>
            <button type="button" className="btn ghost tiny" onClick={() => guard(api.restore(f.task_id))}>
              {L.restore}
            </button>
          </>
        ) : why == null ? (
          <button type="button" className="btn ghost tiny" title={L.dismissTip} onClick={() => setWhy("")}>
            {L.dismiss}
          </button>
        ) : (
          <form
            className="dismiss-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (why.trim()) guard(api.dismiss(f.task_id, why.trim()).then(() => setWhy(null)));
            }}
          >
            <input
              // biome-ignore lint/a11y/noAutofocus: the user just asked to dismiss; the reason is all that is left
              autoFocus
              placeholder={L.dismissWhy}
              value={why}
              onChange={(e) => setWhy(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && setWhy(null)}
            />
            <button type="submit" className="btn primary tiny" disabled={!why.trim()}>
              {L.dismiss}
            </button>
          </form>
        )}
      </dd>
    </>
  );
}

/** The Security view's summary: what is open by severity, what is overdue, how fast fixes come. */
function SecurityStats({ tick, onOpen }: { tick: number; onOpen: (id: number) => void }) {
  const { t: L } = usePrefs();
  const [m, setM] = useState<FindingMetrics | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: tick is the refetch trigger for live board events
  useEffect(() => {
    api
      .metrics()
      .then(setM)
      .catch(() => {});
  }, [tick]);
  if (!m) return null;
  return (
    <div className="sec-stats">
      <span className="sec-stat">
        <b>{m.open_total}</b> {L.openFindings}
      </span>
      {SEVERITIES.filter((s) => m.open[s] > 0).map((s) => (
        <span key={s} className={`pill sev ${s}`}>
          {L.severity[s]} {m.open[s]}
        </span>
      ))}
      <span className="grow" />
      {m.overdue.length > 0 && (
        <button type="button" className="pill retry" title={L.overdueTip} onClick={() => onOpen(m.overdue[0].task_id)}>
          {L.overdueN(m.overdue.length)}
        </button>
      )}
      <span className="muted">{L.fixedVerified(m.fixed, m.verified)}</span>
      <span className="muted">· {L.meanFix(m.mean_days_to_fix)}</span>
    </div>
  );
}

/** The security gate on a task: the sensitive files, the two keys, and the person's key. */
function GateRow({ t, guard }: { t: TaskDetail; guard: Guard }) {
  const { t: L } = usePrefs();
  const who = useWho();
  const files: string[] = JSON.parse(t.sensitive ?? "[]");
  return (
    <>
      <dt>{L.gateLabel}</dt>
      <dd className="static wrap finding-row">
        <span className="ellipsis" title={files.join("\n")}>
          {L.gateFiles(
            files
              .slice(0, 2)
              .map((f) => f.split("/").pop())
              .join(", "),
            Math.max(0, files.length - 2),
          )}
        </span>
        <span className="muted">{L.gateKeys(t.approved_by ? who(t.approved_by) : null, t.sec_approved_by ? who(t.sec_approved_by) : null)}</span>
        {t.status === "review" && !t.sec_approved_by && (
          <button type="button" className="btn primary tiny" title={L.approveSecurityTip} onClick={() => guard(api.securityApprove(t.id))}>
            {L.approveSecurity}
          </button>
        )}
      </dd>
    </>
  );
}

/** A scanner's report, read in the browser and sent to the board, which turns its findings into tasks. */
function ImportDialog({ onClose, onShow, guard }: { onClose: () => void; onShow: () => void; guard: Guard }) {
  const { t: L } = usePrefs();
  const [file, setFile] = useState<File | null>(null);
  const [workdir, setWorkdir] = useState(() => localStorage.getItem("lastWorkdir") ?? "");
  const [ready, setReady] = useState(false);
  const [min, setMin] = useState<Severity>("low");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file || busy) return;
    setBusy(true);
    if (workdir.trim()) localStorage.setItem("lastWorkdir", workdir.trim());
    const report = await file.text();
    await guard(
      api.importFindings({ report, workdir: workdir.trim() || null, status: ready ? "todo" : "backlog", min_severity: min }).then(setResult),
    );
    setBusy(false);
  };

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="modal" onSubmit={submit} onKeyDown={(e) => e.key === "Escape" && onClose()}>
        <div className="modal-head">
          <span className="modal-crumb">{L.importReport}</span>
          <span className="grow" />
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L.close}>
            {Icon.close}
          </button>
        </div>
        <label className="field">
          <span className="label">{L.reportFile}</span>
          <input type="file" accept=".sarif,.json,.jsonl,.ndjson,application/json" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          <span className="hint">{L.importHint}</span>
        </label>
        <label className="field">
          <span className="label">{L.workdir}</span>
          <span className="input-icon">
            {Icon.folder}
            <input className="mono" placeholder="~/code/my-repo" value={workdir} onChange={(e) => setWorkdir(e.target.value)} />
          </span>
        </label>
        <div className="field">
          <span className="label">{L.minSeverity}</span>
          <div className="seg">
            {SEVERITIES.map((s) => (
              <button type="button" key={s} className={min === s ? "on" : ""} onClick={() => setMin(s)}>
                {L.severity[s]}
              </button>
            ))}
          </div>
        </div>
        <label className="check">
          <input type="checkbox" checked={ready} onChange={(e) => setReady(e.target.checked)} />
          <span>
            {L.readyForAgents}
            <span className="hint">{L.readyHint}</span>
          </span>
        </label>
        {result && (
          <div className="import-result">
            <b>{result.format.toUpperCase()}</b>
            <span>
              {L.importDone(
                result.created.length,
                result.reopened.length,
                result.updated,
                result.below_threshold + result.over_limit,
                result.muted ?? 0,
              )}
              {result.verified.length > 0 && ` · ${L.verifiedN(result.verified.length)}`}
            </span>
          </div>
        )}
        <div className="modal-foot">
          <span className="grow" />
          {result ? (
            <button type="button" className="btn primary" onClick={onShow}>
              {L.showFindings}
            </button>
          ) : (
            <>
              <button type="button" className="btn ghost" onClick={onClose}>
                {L.cancel}
              </button>
              <button type="submit" className="btn primary" disabled={!file || busy}>
                {L.importBtn}
              </button>
            </>
          )}
        </div>
      </form>
    </div>
  );
}
