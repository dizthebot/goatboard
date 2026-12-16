/**
 * Telling the person when the board needs them: in the browser (a live `notification` event the UI turns into a
 * desktop notification) and, if they set one, through a webhook (Slack, Discord or any JSON endpoint).
 *
 * The webhook URL is a credential (whoever has a Slack webhook URL can post to that channel): it is stored in the
 * database, never sent back whole by the API, never written to an event, and never seen by agents. What a webhook
 * receives is the kind of notification, the task's id and title, who caused it and a link: no other task text.
 */

import * as board from "./db.ts";
import { clean } from "./findings.ts";

export const NOTIFY_KINDS = ["needs_you", "merge_approval", "blocked", "budget"] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];
export type WebhookFormat = "slack" | "discord" | "json";

export interface Notification {
  kind: NotifyKind | "test";
  task_id: number | null;
  /** the task's title, cleaned: it is text an agent may have written */
  title: string | null;
  /** who caused it: the agent asking, the reviewer asking for a merge */
  actor: string;
  /** one line in English, for webhooks */
  text: string;
  /** the task on the board, or the board */
  url: string;
  created_at: number;
  /** for budget notifications: the money spent and the daily budget */
  spent?: number;
  budget?: number;
  /** for budget notifications about an engine's daily token limit */
  engine?: string;
  used?: number;
  limit?: number;
}

interface Stored {
  webhook_url: string | null;
  kinds: Record<NotifyKind, boolean>;
}

const KEY = "notifications";
const DEFAULTS: Stored = { webhook_url: null, kinds: { needs_you: true, merge_approval: true, blocked: true, budget: true } };
/** Most webhook posts a minute: a loop of agents mentioning @human must not flood a channel. */
export const WEBHOOK_PER_MINUTE = 20;
/** The same kind of notification for the same task is sent once in this window. */
const REPEAT_MS = 60_000;
const TIMEOUT_MS = 5_000;

const stored = (): Stored => {
  const s = board.getSetting<Partial<Stored>>(KEY, {});
  return { webhook_url: s.webhook_url ?? null, kinds: { ...DEFAULTS.kinds, ...s.kinds } };
};

/** Where a webhook goes, without the secret part of its URL (Slack and Discord keep the secret in the path). */
export const maskUrl = (url: string) => {
  const u = new URL(url);
  return `${u.protocol}//${u.host}/…`;
};

/** Slack and Discord get the body their incoming webhooks expect; any other URL gets the notification as JSON. */
export function webhookFormat(url: string): WebhookFormat {
  const u = new URL(url);
  if (u.hostname === "hooks.slack.com") return "slack";
  if (/^(?:canary\.|ptb\.)?discord(?:app)?\.com$/.test(u.hostname) && u.pathname.startsWith("/api/webhooks/")) return "discord";
  return "json";
}

/** https anywhere, or http to this machine (a local relay); no user name or password in the URL. */
export function checkWebhookUrl(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || value.length > 2000) throw new board.BoardError("webhook_url must be a URL of at most 2000 characters");
  let u: URL;
  try {
    u = new URL(value.trim());
  } catch {
    throw new board.BoardError("webhook_url must be a URL");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (!(u.protocol === "https:" || (u.protocol === "http:" && local)))
    throw new board.BoardError("webhook_url must use https (http only to localhost)");
  if (u.username || u.password) throw new board.BoardError("webhook_url must not contain a user name or password");
  return u.toString();
}

// ---------- settings ----------

let last: { at: number; ok: boolean; error?: string } | null = null;

/** The settings as the API shows them: the webhook only by where it goes. */
export function getNotifySettings() {
  const s = stored();
  return {
    kinds: s.kinds,
    webhook: s.webhook_url ? { url: maskUrl(s.webhook_url), format: webhookFormat(s.webhook_url) } : null,
    last_delivery: last,
  };
}

export function setNotifySettings(patch: { kinds?: Partial<Record<string, unknown>>; webhook_url?: unknown }) {
  const s = stored();
  if (patch.kinds != null) {
    if (typeof patch.kinds !== "object" || Array.isArray(patch.kinds)) throw new board.BoardError("kinds must be an object");
    for (const [k, v] of Object.entries(patch.kinds)) {
      if (!NOTIFY_KINDS.includes(k as NotifyKind)) throw new board.BoardError(`kinds: unknown kind ${k}, expected ${NOTIFY_KINDS.join(", ")}`);
      if (typeof v !== "boolean") throw new board.BoardError(`kinds.${k} must be true or false`);
      s.kinds[k as NotifyKind] = v;
    }
  }
  if ("webhook_url" in patch) {
    s.webhook_url = checkWebhookUrl(patch.webhook_url);
    last = null;
  }
  // the event (and so the audit log) records that a webhook is set and where it goes, never its URL
  board.setSetting(KEY, s, { kinds: s.kinds, webhook: s.webhook_url ? maskUrl(s.webhook_url) : null });
  return getNotifySettings();
}

// ---------- what needs the person ----------

let boardUrl = "http://localhost:7777";
const taskUrl = (id: number | null) => (id ? `${boardUrl}/?task=${id}` : `${boardUrl}/`);

function titleOf(id: number | null) {
  if (!id) return null;
  try {
    return clean(board.getTask(id).title, 200);
  } catch {
    return null;
  }
}

/** The notification an event calls for, if any. Kinds turned off are left to the caller. */
export function classify(ev: board.BoardEvent): Notification | null {
  const p = (ev.payload ?? {}) as Record<string, any>;
  const base = { task_id: ev.task_id, actor: ev.actor, created_at: ev.created_at, url: taskUrl(ev.task_id) };
  const title = () => titleOf(ev.task_id);
  // an agent (or the board) mentioned @human: the task is now in Needs you
  if (ev.type === "message.created" && ev.actor !== "human" && Array.isArray(p.mentions) && p.mentions.includes("human")) {
    const t = title();
    return { ...base, kind: "needs_you", title: t, text: `${ev.actor} needs you on #${ev.task_id}: ${t ?? ""}`.trim() };
  }
  // a reviewer asked for a merge and the board waits for the person's yes (in auto mode it is approved at once)
  if (ev.type === "task.merge" && p.merge_state === "requested") {
    const t = title();
    return { ...base, kind: "merge_approval", title: t, text: `#${ev.task_id} is ready to merge and waits for your approval: ${t ?? ""}`.trim() };
  }
  // the board gave up on a task after its last failed attempt; agents blocking a task on purpose ask with @human
  if (ev.type === "task.released" && p.gave_up === true) {
    const t = title();
    return {
      ...base,
      kind: "blocked",
      title: t,
      text: `#${ev.task_id} is blocked: ${p.agent ?? "its agent"} gave up after its last attempt: ${t ?? ""}`.trim(),
    };
  }
  if (ev.type === "runner.budget_reached") {
    const spent = Number(p.spent) || 0;
    const budget = Number(p.budget) || 0;
    return {
      ...base,
      kind: "budget",
      title: null,
      spent,
      budget,
      text: `The daily budget is spent ($${spent.toFixed(2)} of $${budget.toFixed(2)}): agents start no new runs today.`,
    };
  }
  // an engine reached its daily token limit: its agents start nothing else today
  if (ev.type === "runner.token_limit_reached") {
    const used = Number(p.used) || 0;
    const limit = Number(p.limit) || 0;
    const engine = clean(String(p.engine ?? ""), 40);
    return {
      ...base,
      kind: "budget",
      title: null,
      engine,
      used,
      limit,
      text: `${engine} reached its daily token limit (${used} of ${limit}): its agents start no new runs today.`,
    };
  }
  return null;
}

// ---------- webhook ----------

/** Slack reads <, > and & as markup (links, @channel): text from the board is escaped. */
const slackEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function webhookBody(format: WebhookFormat, n: Notification): unknown {
  if (format === "slack") return { text: `${slackEscape(n.text)} <${n.url}|Open in GoatBoard>` };
  // no mention of anyone, whatever the text says
  if (format === "discord") return { content: `${n.text}\n<${n.url}>`, allowed_mentions: { parse: [] } };
  return { ...n, source: "goatboard" };
}

const sentAt: number[] = [];

/** Posts a notification to the webhook, if there is one. Never throws: the outcome is in last_delivery. */
export async function deliver(n: Notification): Promise<{ ok: boolean; error?: string; skipped?: boolean }> {
  const url = stored().webhook_url;
  if (!url) return { ok: true, skipped: true };
  const t = Date.now();
  while (sentAt.length && t - sentAt[0] > 60_000) sentAt.shift();
  if (sentAt.length >= WEBHOOK_PER_MINUTE) {
    last = { at: t, ok: false, error: `more than ${WEBHOOK_PER_MINUTE} a minute: not sent` };
    return last;
  }
  sentAt.push(t);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(webhookBody(webhookFormat(url), n)),
      // a redirect could take the post somewhere else
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    last = res.ok ? { at: t, ok: true } : { at: t, ok: false, error: `HTTP ${res.status}` };
  } catch (e) {
    last = { at: t, ok: false, error: (e as Error).name === "TimeoutError" ? "no answer in 5 seconds" : String((e as Error).message).slice(0, 200) };
  }
  return last;
}

// ---------- wiring ----------

const recent = new Map<string, number>();
let listener: ((ev: board.BoardEvent) => void) | null = null;

/** What happens with one notification: shown live (the UI decides on a desktop notification) and posted. */
function publish(n: Notification) {
  board.emitLive("notification", n);
  void deliver(n);
}

function onEvent(ev: board.BoardEvent) {
  if (ev.type === "notification") return;
  const n = classify(ev);
  if (!n || n.kind === "test" || !stored().kinds[n.kind]) return;
  const key = `${n.kind}:${n.task_id ?? n.engine ?? ""}`;
  const prev = recent.get(key);
  if (prev && n.created_at - prev < REPEAT_MS) return;
  // asking for a merge also mentions @human in the thread: one notification for it, not two
  const merge = recent.get(`merge_approval:${n.task_id ?? ""}`);
  if (n.kind === "needs_you" && merge && n.created_at - merge < REPEAT_MS) return;
  recent.set(key, n.created_at);
  if (recent.size > 1000) recent.clear();
  publish(n);
}

/** Starts listening to the board. `url` is the board's address, for the links in notifications. */
export function startNotifications(url: string) {
  boardUrl = url.replace(/\/$/, "");
  if (listener) return;
  listener = onEvent;
  board.bus.on("event", listener);
}

export function stopNotifications() {
  if (listener) board.bus.off("event", listener);
  listener = null;
  recent.clear();
  sentAt.length = 0;
  last = null;
}

/** A test notification, to check the browser and the webhook from Settings. */
export async function sendTest() {
  const n: Notification = {
    kind: "test",
    task_id: null,
    title: null,
    actor: "human",
    text: "Test notification from GoatBoard: notifications reach you here.",
    url: taskUrl(null),
    created_at: Date.now(),
  };
  board.emitLive("notification", n);
  return deliver(n);
}
