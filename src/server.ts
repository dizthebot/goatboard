import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { AGENTS_DIR, deleteAgent, saveAgent } from "./agents.ts";
import { auditJsonl } from "./audit.ts";
import { type Caller, COOKIE, identify, loadBoardToken, sameSecret, secretOf, TOKEN_FILE } from "./auth.ts";
import * as board from "./db.ts";
import { taskDiff } from "./diff.ts";
import * as findings from "./findings.ts";
import { approveAsPerson } from "./gate.ts";
import { approveMerge, cancelMerge, requestMerge } from "./github.ts";
import { allowedHosts, hostOf, isAllowed, isRemoteHost, sessionCookie } from "./hosts.ts";
import { handleMcp } from "./mcp.ts";
import * as notify from "./notify.ts";
import * as runner from "./runner.ts";

const app = new Hono<{ Variables: { caller: Caller } }>();
const BOARD_TOKEN = loadBoardToken();
// names other than localhost that the person put a proxy or tunnel on (see hosts.ts); a bad list stops the server
const ALLOWED_HOSTS = allowedHosts();

app.onError((err, c) => {
  const code = err instanceof board.BoardError ? err.code : 500;
  if (code === 500) console.error(err);
  // internal errors stay in the server's log: their messages can hold file paths and SQL
  return c.json({ error: code === 500 ? "internal error" : err.message }, code as 400);
});

// The UI may not be framed by another site, which could trick a click on "start agents".
app.use("*", async (c, next) => {
  await next();
  c.header("X-Frame-Options", "DENY");
  c.header("Content-Security-Policy", "frame-ancestors 'none'");
  c.header("X-Content-Type-Options", "nosniff");
});

// only accept requests addressed to localhost, or to a name the person listed (blocks DNS-rebinding from web pages)
app.use("*", async (c, next) => {
  if (!isAllowed(hostOf(c.req.header("host")), ALLOWED_HOSTS)) return c.text("forbidden host", 403);
  await next();
});

// Writes only from this machine's own pages or from non-browser clients (CLI, MCP). A web page you
// visit could otherwise send a "simple" cross-site POST that skips the CORS preflight.
app.use("*", async (c, next) => {
  if (c.req.method === "GET" || c.req.method === "HEAD") return next();
  const origin = c.req.header("origin");
  if (origin) {
    let host = "";
    try {
      host = new URL(origin).hostname;
    } catch {}
    if (!isAllowed(host, ALLOWED_HOSTS)) return c.text("forbidden origin", 403);
  }
  // /mcp too: the MCP SDK refuses other types already, and this does not depend on it
  if ((c.req.path.startsWith("/api/") || c.req.path === "/mcp") && !(c.req.header("content-type") ?? "").startsWith("application/json")) {
    return c.text("content-type must be application/json", 415);
  }
  await next();
});

// No request needs more than this; a bigger one is refused before it is read.
const MAX_BODY = 1024 * 1024;
const limit = bodyLimit({ maxSize: MAX_BODY, onError: (c) => c.json({ error: `request body is larger than ${MAX_BODY} bytes` }, 413) });
// a scanner's report can be large (CodeQL's SARIF often is)
const MAX_REPORT = 32 * 1024 * 1024;
const reportLimit = bodyLimit({ maxSize: MAX_REPORT, onError: (c) => c.json({ error: `the report is larger than ${MAX_REPORT} bytes` }, 413) });
app.use("/api/*", (c, next) => (c.req.path === "/api/findings/import" ? reportLimit(c, next) : limit(c, next)));
app.use("/mcp", limit);

// Every API and MCP request needs a secret (see auth.ts): other accounts on this machine can reach
// 127.0.0.1 too. Only the health check (used by CI) and the UI's sign-in are open.
app.use("*", async (c, next) => {
  const path = c.req.path;
  const open = path === "/api/health" || (path === "/api/session" && c.req.method === "POST");
  if (!(path.startsWith("/api/") || path === "/mcp") || open) return next();
  const caller = identify(secretOf(c.req.raw.headers), BOARD_TOKEN);
  // run tokens are for the board's MCP tools only, not for the REST API
  if (!caller || (caller.kind === "run" && path !== "/mcp"))
    return c.json({ error: `unauthorized: send the board token (in ${TOKEN_FILE}) as "Authorization: Bearer <token>"` }, 401);
  c.set("caller", caller);
  await next();
});

/** The UI signs in once with the link the server prints; the token then lives in an HttpOnly cookie. */
app.post("/api/session", async (c) => {
  const { token } = await c.req.json<{ token?: unknown }>().catch(() => ({ token: undefined }));
  if (typeof token !== "string" || !sameSecret(token, BOARD_TOKEN)) return c.json({ error: "wrong token" }, 401);
  c.header("Set-Cookie", sessionCookie(COOKIE, BOARD_TOKEN, isRemoteHost(hostOf(c.req.header("host")), ALLOWED_HOSTS)));
  return c.json({ ok: true });
});
// whether this browser is signed in (the middleware already answered 401 if not)
app.get("/api/session", (c) => c.json({ ok: true }));

const actor = (c: { req: { header: (k: string) => string | undefined } }) => c.req.header("x-actor") ?? "human";
const id = (s: string) => {
  const n = Number(s);
  if (!Number.isInteger(n)) throw new board.BoardError(`invalid id: ${s}`);
  return n;
};

// ---------- MCP (agents) ----------
app.all("/mcp", (c) => handleMcp(c.req.raw, c.get("caller")));

// ---------- board ----------
app.get("/api/health", (c) => c.json({ ok: true }));

app.get("/api/tasks", (c) =>
  c.json(
    board.listTasks({
      status: c.req.query("status"),
      type: c.req.query("type"),
      assignee: c.req.query("assignee"),
      parent_id: c.req.query("parent") ? id(c.req.query("parent")!) : undefined,
    }),
  ),
);
app.post("/api/tasks", async (c) => c.json(board.createTask(await c.req.json(), actor(c)), 201));
app.get("/api/tasks/:id", (c) => c.json(board.getTask(id(c.req.param("id")))));
// what the task's branch changes; 204 while it has no branch to show
app.get("/api/tasks/:id/diff", async (c) => {
  const d = await taskDiff(id(c.req.param("id")));
  return d ? c.json(d) : c.body(null, 204);
});
app.patch("/api/tasks/:id", async (c) => {
  const { note, ...patch } = await c.req.json<any>();
  return c.json(board.updateTask(id(c.req.param("id")), patch, actor(c), note));
});
app.delete("/api/tasks/:id", (c) => {
  const taskId = id(c.req.param("id"));
  const doomed = new Set(board.subtreeIds(taskId));
  for (const r of runner.liveRuns()) if (doomed.has(r.task_id)) runner.killRun(r.id);
  board.deleteTask(taskId, actor(c));
  return c.body(null, 204);
});
app.post("/api/tasks/:id/messages", async (c) => {
  const { body } = await c.req.json<any>();
  return c.json(board.addMessage(id(c.req.param("id")), actor(c), body), 201);
});
app.post("/api/tasks/:id/heartbeat", (c) => c.json(board.heartbeat(id(c.req.param("id")), actor(c))));

app.post("/api/claim", async (c) => {
  const { taskId, role, from } = await c.req.json<any>().catch(() => ({}));
  const task = board.claimTask(actor(c), { taskId, role, from });
  return c.json({ task });
});

// the person merges a task in review, or approves the merge an agent asked for
app.post("/api/tasks/:id/merge", async (c) => {
  const taskId = id(c.req.param("id"));
  if (board.getTask(taskId).merge_state === "requested") approveMerge(taskId, actor(c));
  else await requestMerge(taskId, actor(c), { trusted: true });
  return c.json(board.getTask(taskId));
});
app.delete("/api/tasks/:id/merge", (c) => {
  cancelMerge(id(c.req.param("id")), actor(c));
  return c.body(null, 204);
});

// ---------- security findings ----------
app.post("/api/findings/import", async (c) => c.json(findings.importFindings(await c.req.json(), actor(c)), 201));
app.get("/api/findings/metrics", (c) => c.json(findings.findingMetrics()));
// the audit log as JSON lines (audit.ts): a download for a SIEM or for compliance
app.get("/api/audit", (c) => {
  const body = auditJsonl({ since: c.req.query("since"), until: c.req.query("until"), tools: c.req.query("tools") !== "false" });
  c.header("Content-Type", "application/x-ndjson; charset=utf-8");
  c.header("Content-Disposition", `attachment; filename="goatboard-audit-${new Date().toISOString().slice(0, 10)}.jsonl"`);
  return c.body(body);
});
app.get("/api/findings", (c) => c.json(findings.listFindings({ state: c.req.query("state"), severity: c.req.query("severity") })));
app.post("/api/tasks/:id/dismiss", async (c) => {
  const { reason } = await c.req.json<{ reason?: string }>().catch(() => ({ reason: undefined }));
  return c.json(findings.dismissFinding(id(c.req.param("id")), reason ?? "", actor(c)));
});
app.post("/api/tasks/:id/security-approval", (c) => c.json(approveAsPerson(id(c.req.param("id")))));
app.delete("/api/tasks/:id/dismiss", (c) => c.json(findings.restoreFinding(id(c.req.param("id")), actor(c))));

app.get("/api/needs-you", (c) => c.json(board.needsYou()));
app.post("/api/tasks/:id/handled", (c) => {
  board.markHandled(id(c.req.param("id")), actor(c));
  return c.body(null, 204);
});
app.get("/api/inbox/:agent", (c) => c.json(board.inbox(c.req.param("agent"), Number(c.req.query("since") ?? 0))));
app.get("/api/events", (c) => c.json(board.listEvents(Number(c.req.query("since") ?? 0))));

app.get("/api/agents", (c) => {
  const state = new Map((board.listAgents() as any[]).map((a) => [a.name, a]));
  const configured = runner.getAgents().map(({ prompt, file, ...cfg }) => ({
    ...cfg,
    file: relative(process.cwd(), file),
    status: state.get(cfg.name)?.status ?? "idle",
    current_task: state.get(cfg.name)?.current_task ?? null,
    last_seen: state.get(cfg.name)?.last_seen ?? null,
    configured: true,
  }));
  const others = [...state.values()].filter((a) => !configured.some((c) => c.name === a.name)).map((a) => ({ ...a, configured: false }));
  return c.json([...configured, ...others]);
});

// The agent editor: the same agents/*.md files the runner reads.
const agentError = (e: unknown) => new board.BoardError((e as Error).message, /not found/.test((e as Error).message) ? 404 : 400);
const agentChanged = (name: string, c: Parameters<typeof actor>[0]) => {
  runner.getAgents();
  board.emit("agent.updated", actor(c), null, { name });
};
app.get("/api/agents/:name/config", (c) => {
  const a = runner.getAgents().find((x) => x.name === c.req.param("name"));
  if (!a) throw new board.BoardError("agent not found", 404);
  return c.json({ ...a, file: relative(process.cwd(), a.file) });
});
app.post("/api/agents", async (c) => {
  let a: ReturnType<typeof saveAgent>;
  try {
    a = saveAgent(AGENTS_DIR, await c.req.json());
  } catch (e) {
    throw agentError(e);
  }
  agentChanged(a.name, c);
  return c.json({ ...a, file: relative(process.cwd(), a.file) }, 201);
});
app.put("/api/agents/:name", async (c) => {
  const previous = c.req.param("name");
  let a: ReturnType<typeof saveAgent>;
  try {
    a = saveAgent(AGENTS_DIR, await c.req.json(), previous);
  } catch (e) {
    throw agentError(e);
  }
  agentChanged(a.name, c);
  return c.json({ ...a, file: relative(process.cwd(), a.file) });
});
app.delete("/api/agents/:name", (c) => {
  const name = c.req.param("name");
  if (runner.liveRuns().some((r) => r.agent === name)) throw new board.BoardError(`${name} is running; stop it first`, 409);
  try {
    deleteAgent(AGENTS_DIR, name);
  } catch (e) {
    throw agentError(e);
  }
  agentChanged(name, c);
  return c.json({ ok: true });
});

// ---------- runner ----------
app.get("/api/runner", (c) => c.json(runner.runnerState()));
app.patch("/api/runner", async (c) => {
  const patch = await c.req.json<any>();
  const next = runner.setSettings({
    ...(patch.enabled != null && { enabled: !!patch.enabled }),
    // clamped to 1–MAX_CONCURRENCY by setSettings
    ...(patch.concurrency != null && { concurrency: Number(patch.concurrency) }),
    ...(patch.daily_budget_usd != null && { daily_budget_usd: Math.max(0, Number(patch.daily_budget_usd)) }),
    ...(patch.pull_requests != null && { pull_requests: patch.pull_requests }),
    ...(patch.security_gate != null && { security_gate: patch.security_gate }),
    ...(patch.sensitive_paths != null && { sensitive_paths: patch.sensitive_paths }),
    ...(patch.daily_token_limits != null && { daily_token_limits: patch.daily_token_limits }),
  });
  return c.json({ ...runner.runnerState(), ...next });
});
// ---------- notifications ----------
app.get("/api/notifications", (c) => c.json(notify.getNotifySettings()));
app.patch("/api/notifications", async (c) => c.json(notify.setNotifySettings(await c.req.json())));
app.post("/api/notifications/test", async (c) => c.json(await notify.sendTest()));

app.post("/api/runner/stop-all", (c) => {
  runner.setSettings({ enabled: false });
  runner.killAll();
  return c.json({ ok: true });
});
app.get("/api/runs", (c) =>
  c.json(board.listRuns({ task_id: c.req.query("task") ? id(c.req.query("task")!) : undefined, status: c.req.query("status") })),
);
app.get("/api/runs/:id/log", (c) => {
  const run = board.getRun(id(c.req.param("id")));
  if (!run) throw new board.BoardError("run not found", 404);
  return c.json(runner.readRunLog(run));
});
app.post("/api/runs/:id/kill", (c) => {
  runner.killRun(id(c.req.param("id")));
  return c.json({ ok: true });
});

// ---------- live stream for the UI ----------
app.get("/api/stream", (c) =>
  streamSSE(c, async (stream) => {
    const send = (ev: board.BoardEvent) => stream.writeSSE({ event: ev.type, data: JSON.stringify(ev), id: String(ev.id) });
    board.bus.on("event", send);
    const ping = setInterval(() => stream.writeSSE({ event: "ping", data: "" }), 20_000);
    await new Promise<void>((resolve) => stream.onAbort(resolve));
    clearInterval(ping);
    board.bus.off("event", send);
  }),
);

// an unknown API path is an error, not the UI's index.html
app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

// ---------- UI (built by `npm run build`) ----------
const dist = resolve(import.meta.dirname, "../web/dist");
if (existsSync(dist)) {
  const root = relative(process.cwd(), dist) || ".";
  app.use("/*", serveStatic({ root }));
  app.get("*", serveStatic({ path: join(root, "index.html") }));
} else {
  app.get("/", (c) => c.text("UI not built: run `npm run build` (or `npm run dev` and open http://localhost:5173)"));
}

const port = Number(process.env.PORT ?? 7777);
serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => {
  console.log(`GoatBoard on http://localhost:${port}`);
  console.log(`Open http://localhost:${port}/?token=${BOARD_TOKEN} to sign the browser in (once per browser).`);
  if (ALLOWED_HOSTS.length) console.log(`Also answering to ${ALLOWED_HOSTS.join(", ")}, through your proxy or tunnel (HTTPS).`);
  runner.startRunner(port);
  notify.startNotifications(`http://localhost:${port}`);
});
