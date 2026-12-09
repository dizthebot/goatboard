import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { streamSSE } from "hono/streaming";
import * as board from "./db.ts";

const app = new Hono();

app.onError((err, c) => {
  const code = err instanceof board.BoardError ? err.code : 500;
  if (code === 500) console.error(err);
  return c.json({ error: err.message }, code as 400);
});

const actor = (c: { req: { header: (k: string) => string | undefined } }) => c.req.header("x-actor") ?? "human";
const id = (s: string) => {
  const n = Number(s);
  if (!Number.isInteger(n)) throw new board.BoardError(`invalid id: ${s}`);
  return n;
};

app.get("/api/health", (c) => c.json({ ok: true }));

app.get("/api/tasks", (c) =>
  c.json(
    board.listTasks({
      status: c.req.query("status"),
      assignee: c.req.query("assignee"),
      parent_id: c.req.query("parent") ? id(c.req.query("parent")!) : undefined,
    }),
  ),
);
app.post("/api/tasks", async (c) => c.json(board.createTask(await c.req.json(), actor(c)), 201));
app.get("/api/tasks/:id", (c) => c.json(board.getTask(id(c.req.param("id")))));
app.patch("/api/tasks/:id", async (c) => {
  const { note, ...patch } = await c.req.json<any>();
  return c.json(board.updateTask(id(c.req.param("id")), patch, actor(c), note));
});
app.delete("/api/tasks/:id", (c) => {
  board.deleteTask(id(c.req.param("id")), actor(c));
  return c.body(null, 204);
});
app.post("/api/tasks/:id/messages", async (c) => {
  const { body } = await c.req.json<any>();
  return c.json(board.addMessage(id(c.req.param("id")), actor(c), body), 201);
});
app.post("/api/tasks/:id/heartbeat", (c) => c.json(board.heartbeat(id(c.req.param("id")), actor(c))));

app.post("/api/claim", async (c) => {
  const { taskId, role } = await c.req.json<any>().catch(() => ({}));
  const task = board.claimTask(actor(c), { taskId, role });
  return c.json({ task });
});

app.get("/api/inbox/:agent", (c) => c.json(board.inbox(c.req.param("agent"), Number(c.req.query("since") ?? 0))));
app.get("/api/agents", (c) => c.json(board.listAgents()));
app.get("/api/events", (c) => c.json(board.listEvents(Number(c.req.query("since") ?? 0))));

// live stream for the UI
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

setInterval(() => board.reapExpiredLeases(), 30_000);

const port = Number(process.env.PORT ?? 7777);
serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => console.log(`agent-board on http://localhost:${port}`));
