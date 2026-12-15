import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";

// db.ts opens its database on import, and agents.ts reads its folder then: point both at throwaway ones first.
const dir = mkdtempSync(join(tmpdir(), "goatboard-mcp-import-"));
process.env.BOARD_DB = join(dir, "board.db");
process.env.BOARD_AGENTS_DIR = join(dir, "agents");
mkdirSync(process.env.BOARD_AGENTS_DIR);
const agent = (name: string, extra = "") =>
  writeFileSync(join(dir, "agents", `${name}.md`), `---\nname: ${name}\npicks: todo\n${extra}---\nScan things.\n`);
agent("scanner", "can_import_findings: true\n");
agent("dev");

const { handleMcp, AGENT_IMPORT_LIMIT } = await import("./mcp.ts");
const board = await import("./db.ts");
const { listFindings, importFindings } = await import("./findings.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

const repo = join(dir, "shop");
mkdirSync(repo);

beforeEach(() => {
  for (const t of board.listTasks()) if (!t.parent_id) board.deleteTask(t.id);
});

const nuclei = (...ids: string[]) =>
  ids
    .map((id) => JSON.stringify({ "template-id": id, info: { name: `Issue ${id}`, severity: "high" }, "matched-at": `http://localhost:3000/${id}` }))
    .join("\n");

async function call(caller: { kind: "run"; agent: string } | { kind: "owner" }, args: unknown) {
  const req = new Request("http://127.0.0.1/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "import_findings", arguments: args } }),
  });
  const who = caller.kind === "run" ? { kind: "run" as const, agent: caller.agent, role: caller.agent, run_id: 1 } : { kind: "owner" as const };
  const res = await handleMcp(req, who as never);
  const r = (await res.json()).result as { isError?: boolean; content: { text: string }[] };
  return { error: r.isError ? r.content[0].text : undefined, out: r.isError ? undefined : JSON.parse(r.content[0].text) };
}

/** A task in the repo, claimed by `who`. */
function claimed(who: string) {
  const t = board.createTask({ title: "Scan the shop", workdir: repo, assignee: who });
  const c = board.claimTask(who, { taskId: t.id });
  assert.ok(c);
  return t;
}

describe("import_findings", () => {
  test("an allowed agent imports a report for the task it claimed: Backlog, its workdir, a note in the thread", async () => {
    const t = claimed("scanner");
    const { error, out } = await call({ kind: "run", agent: "scanner" }, { report: nuclei("a", "b"), task_id: t.id });
    assert.equal(error, undefined);
    assert.equal(out.created.length, 2);
    for (const id of out.created) {
      const task = board.getTask(id);
      assert.equal(task.status, "backlog");
      assert.equal(task.workdir, repo);
    }
    const note = board.getTask(t.id).messages.at(-1)!;
    assert.equal(note.author, "scanner");
    assert.match(note.body, /Imported a nuclei report: 2 reported; new: #\d+, #\d+/);
  });

  test("an agent without can_import_findings is refused", async () => {
    const t = claimed("dev");
    const { error } = await call({ kind: "run", agent: "dev" }, { report: nuclei("a"), task_id: t.id });
    assert.match(error!, /dev may not import findings/);
    assert.equal(listFindings().length, 0);
  });

  test("an agent imports only for a task it has claimed, and never names a folder", async () => {
    const mine = claimed("scanner");
    const free = board.createTask({ title: "Someone else's", workdir: repo });
    const r1 = await call({ kind: "run", agent: "scanner" }, { report: nuclei("a") });
    assert.match(r1.error!, /task_id is required/);
    const r2 = await call({ kind: "run", agent: "scanner" }, { report: nuclei("a"), task_id: free.id });
    assert.match(r2.error!, /claim task \d+ first/);
    const r3 = await call({ kind: "run", agent: "scanner" }, { report: nuclei("a"), task_id: mine.id, workdir: "/etc" });
    assert.match(r3.error!, /not workdir/);
    assert.equal(listFindings().length, 0);
  });

  test("an agent's scan never verifies a fix, and is capped", async () => {
    importFindings({ report: nuclei("old"), workdir: repo });
    const [old] = listFindings();
    board.updateTask(old.task_id, { status: "done" }, "human");
    const t = claimed("scanner");
    // the report leaves "old" out, as a doctored one would
    const many = nuclei(...Array.from({ length: AGENT_IMPORT_LIMIT + 5 }, (_, i) => `n${i}`));
    const { out } = await call({ kind: "run", agent: "scanner" }, { report: many, task_id: t.id, limit: 1000 });
    assert.equal(out.created.length, AGENT_IMPORT_LIMIT);
    assert.equal(out.over_limit, 5);
    assert.deepEqual(out.verified, []);
    assert.equal(listFindings().find((f) => f.task_id === old.task_id)!.state, "fixed", "fixed, not verified");
  });

  test("the person may import for any folder, and their scans still verify", async () => {
    importFindings({ report: nuclei("old"), workdir: repo });
    const [old] = listFindings();
    board.updateTask(old.task_id, { status: "done" }, "human");
    const { out } = await call({ kind: "owner" }, { report: "", format: "nuclei", workdir: repo });
    assert.deepEqual(out.verified, [old.task_id]);
  });
});
