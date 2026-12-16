import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import type { BoardEvent } from "./db.ts";

// db.ts opens its database on import: a throwaway one
const dir = mkdtempSync(join(tmpdir(), "goatboard-notify-test-"));
process.env.BOARD_DB = join(dir, "board.db");
const board = await import("./db.ts");
const notify = await import("./notify.ts");

// a stand-in webhook receiver on this machine
let server: Server;
let hookUrl = "";
let received: { path: string; body: any }[] = [];
let status = 200;
before(async () => {
  server = createServer((req: IncomingMessage, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push({ path: req.url ?? "", body: JSON.parse(body) });
      res.writeHead(status).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  hookUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/hook/secret-part`;
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  received = [];
  status = 200;
  notify.setNotifySettings({ webhook_url: null, kinds: { needs_you: true, merge_approval: true, blocked: true, budget: true } });
});
afterEach(() => notify.stopNotifications());

/** What the board emits live while `fn` runs. */
function live(fn: () => void) {
  const seen: BoardEvent[] = [];
  const on = (ev: BoardEvent) => ev.type === "notification" && seen.push(ev);
  board.bus.on("event", on);
  try {
    fn();
  } finally {
    board.bus.off("event", on);
  }
  return seen.map((e) => e.payload as any);
}

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
};

const ev = (type: string, payload: unknown, task_id: number | null = null, actor = "dev"): BoardEvent => ({
  id: 1,
  type,
  task_id,
  actor,
  payload,
  created_at: Date.now(),
});

describe("what needs the person", () => {
  test("an @human mention, a merge waiting for approval, a task given up on, the budget", () => {
    const t = board.createTask({ title: "Fix login <!channel> @dev" });
    const n = notify.classify(ev("message.created", { mentions: ["human"] }, t.id))!;
    assert.equal(n.kind, "needs_you");
    assert.equal(n.task_id, t.id);
    assert.match(n.text, new RegExp(`^dev needs you on #${t.id}: Fix login`));
    assert.ok(!n.title!.includes("@dev"), "the title is cleaned: no mention survives");
    assert.match(n.url, new RegExp(`/\\?task=${t.id}$`));
    assert.equal(notify.classify(ev("task.merge", { merge_state: "requested" }, t.id, "reviewer"))?.kind, "merge_approval");
    assert.equal(notify.classify(ev("task.released", { agent: "dev", status: "blocked", gave_up: true }, t.id, "system"))?.kind, "blocked");
    const b = notify.classify(ev("runner.budget_reached", { spent: 10.5, budget: 10 }, null, "system"))!;
    assert.equal(b.kind, "budget");
    assert.match(b.text, /\$10\.50 of \$10\.00/);
  });

  test("not what the person did, nor what needs nobody", () => {
    const t = board.createTask({ title: "x" });
    assert.equal(notify.classify(ev("message.created", { mentions: ["human"] }, t.id, "human")), null, "their own message");
    assert.equal(notify.classify(ev("message.created", { mentions: ["dev"] }, t.id)), null);
    assert.equal(notify.classify(ev("task.merge", { merge_state: "approved" }, t.id)), null, "auto mode needs no approval");
    assert.equal(notify.classify(ev("task.released", { agent: "dev", status: "todo" }, t.id)), null, "an attempt left");
    assert.equal(notify.classify(ev("task.released", { agent: "dev", status: "blocked", gave_up: false }, t.id)), null, "already blocked");
    assert.equal(notify.classify(ev("task.updated", { after: { status: "blocked" } }, t.id)), null, "agents ask with @human");
  });
});

describe("settings", () => {
  test("the webhook URL is checked, shown only by where it goes, and never written to an event", () => {
    const seen: BoardEvent[] = [];
    const on = (e: BoardEvent) => seen.push(e);
    board.bus.on("event", on);
    const s = notify.setNotifySettings({ webhook_url: "https://hooks.slack.com/services/T000/B000/XXXXsecret" });
    board.bus.off("event", on);
    assert.deepEqual(s.webhook, { url: "https://hooks.slack.com/…", format: "slack" });
    assert.ok(!JSON.stringify(seen).includes("XXXXsecret"), "not in the settings.updated event");
    assert.ok(!JSON.stringify(board.listEvents()).includes("XXXXsecret"), "not in the stored events (the audit log)");
    assert.ok(!JSON.stringify(notify.getNotifySettings()).includes("XXXXsecret"), "not in what the API answers");

    assert.throws(() => notify.setNotifySettings({ webhook_url: "http://example.com/hook" }), /https/);
    assert.throws(() => notify.setNotifySettings({ webhook_url: "ftp://example.com/hook" }), /https/);
    assert.throws(() => notify.setNotifySettings({ webhook_url: `https://${["user", "pass"].join(":")}@example.com/hook` }), /user name or password/);
    assert.throws(() => notify.setNotifySettings({ webhook_url: "not a url" }), /must be a URL/);
    assert.throws(() => notify.setNotifySettings({ kinds: { everything: true } }), /unknown kind/);
    assert.throws(() => notify.setNotifySettings({ kinds: { budget: "yes" } }), /true or false/);
    assert.equal(notify.setNotifySettings({ webhook_url: "http://localhost:9000/x" }).webhook?.format, "json", "http to this machine");
    assert.equal(notify.setNotifySettings({ webhook_url: "" }).webhook, null, "empty removes it");
  });

  test("Slack, Discord and JSON bodies, with nobody mentioned and no markup from the board's text", () => {
    assert.equal(notify.webhookFormat("https://discord.com/api/webhooks/1/abc"), "discord");
    assert.equal(notify.webhookFormat("https://discord.com/other"), "json");
    assert.equal(notify.webhookFormat("https://example.com/hooks.slack.com"), "json");
    const n = {
      kind: "needs_you",
      task_id: 3,
      title: "a <!channel> & b",
      actor: "dev",
      text: "dev needs you on #3: a <!channel> & b",
      url: "http://localhost:7777/?task=3",
      created_at: 1,
    } as const;
    assert.deepEqual(notify.webhookBody("slack", n), {
      text: "dev needs you on #3: a &lt;!channel&gt; &amp; b <http://localhost:7777/?task=3|Open in GoatBoard>",
    });
    const d = notify.webhookBody("discord", n) as any;
    assert.deepEqual(d.allowed_mentions, { parse: [] });
    assert.match(d.content, /<http:\/\/localhost:7777\/\?task=3>$/);
    assert.deepEqual(notify.webhookBody("json", n), { ...n, source: "goatboard" });
  });
});

describe("delivery", () => {
  test("a mention of @human is shown live and posted to the webhook, once", async () => {
    notify.setNotifySettings({ webhook_url: hookUrl });
    notify.startNotifications("http://localhost:7777/");
    const t = board.createTask({ title: "Pick a database" });
    const shown = live(() => {
      board.addMessage(t.id, "dev", "Postgres or SQLite? @human");
      board.addMessage(t.id, "dev", "@human still waiting");
    });
    assert.equal(shown.length, 1, "the same kind for the same task within a minute is sent once");
    assert.equal(shown[0].kind, "needs_you");
    assert.equal(shown[0].url, `http://localhost:7777/?task=${t.id}`);
    await until(() => received.length > 0);
    assert.equal(received.length, 1);
    assert.equal(received[0].path, "/hook/secret-part");
    assert.equal(received[0].body.kind, "needs_you");
    assert.equal(received[0].body.title, "Pick a database");
    assert.ok(!JSON.stringify(received[0].body).includes("Postgres"), "no task text beyond the title");
    await until(() => notify.getNotifySettings().last_delivery != null);
    assert.equal(notify.getNotifySettings().last_delivery?.ok, true);
  });

  test("a merge request is one notification, though it also mentions @human", () => {
    notify.startNotifications("http://localhost:7777");
    const t = board.createTask({ title: "Ship it" });
    const shown = live(() => {
      board.setMerge(t.id, { state: "requested", by: "reviewer", sha: "abc" }, "reviewer");
      board.addMessage(t.id, "reviewer", "@human I ask to merge board/task-1 at abc.");
    });
    assert.deepEqual(
      shown.map((n) => n.kind),
      ["merge_approval"],
    );
  });

  test("the board giving up on a task after its last attempt", () => {
    notify.startNotifications("http://localhost:7777");
    const t = board.createTask({ title: "Flaky", status: "todo" });
    assert.equal(board.claimTask("dev", { taskId: t.id })?.id, t.id);
    const shown = live(() => board.releaseTask(t.id, "dev", "run failed", { countAttempt: true, maxAttempts: 1 }));
    assert.deepEqual(
      shown.map((n) => [n.kind, n.task_id]),
      [["blocked", t.id]],
    );
  });

  test("kinds turned off are not sent", () => {
    notify.setNotifySettings({ kinds: { needs_you: false } });
    notify.startNotifications("http://localhost:7777");
    const t = board.createTask({ title: "x" });
    assert.equal(live(() => board.addMessage(t.id, "dev", "@human ?")).length, 0);
  });

  test("a failing webhook is reported, not thrown; the test notification goes out on demand", async () => {
    notify.setNotifySettings({ webhook_url: hookUrl });
    status = 500;
    assert.deepEqual(await notify.sendTest(), notify.getNotifySettings().last_delivery);
    assert.equal(notify.getNotifySettings().last_delivery?.error, "HTTP 500");
    assert.equal(received.at(-1)?.body.kind, "test");
    notify.setNotifySettings({ webhook_url: "http://127.0.0.1:1/nothing-listens" });
    const r = await notify.sendTest();
    assert.equal(r.ok, false);
    notify.setNotifySettings({ webhook_url: null });
    assert.deepEqual(await notify.sendTest(), { ok: true, skipped: true }, "no webhook: only the browser");
  });

  test(`at most ${20} posts a minute`, async () => {
    notify.setNotifySettings({ webhook_url: hookUrl });
    const results = [];
    for (let i = 0; i < notify.WEBHOOK_PER_MINUTE + 2; i++) results.push(await notify.sendTest());
    assert.equal(results.filter((r) => r.ok).length, notify.WEBHOOK_PER_MINUTE);
    assert.match(results.at(-1)!.error!, /a minute/);
  });
});
