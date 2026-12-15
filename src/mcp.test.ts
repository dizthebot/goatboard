import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

// mcp.ts imports db.ts, which opens its database on import.
const dir = mkdtempSync(join(tmpdir(), "goatboard-mcp-"));
process.env.BOARD_DB = join(dir, "board.db");
const { checkStatusChange, handleMcp } = await import("./mcp.ts");
const board = await import("./db.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

describe("checkStatusChange (what an agent run may do to a status)", () => {
  const free = { id: 1, claimed_by: null };
  const mine = { id: 2, claimed_by: "dev" };
  const theirs = { id: 3, claimed_by: "reviewer" };

  test("other fields are not limited", () => {
    assert.doesNotThrow(() => checkStatusChange(theirs, undefined, "dev", false));
  });

  test("a task claimed by another agent is theirs", () => {
    assert.throws(() => checkStatusChange(theirs, "todo", "dev", false), /claimed by reviewer/);
    assert.doesNotThrow(() => checkStatusChange(mine, "review", "dev", false));
    assert.doesNotThrow(() => checkStatusChange(free, "blocked", "dev", false));
  });

  test("only a reviewer marks work done", () => {
    assert.throws(() => checkStatusChange(mine, "done", "dev", false), /only a reviewer/);
    assert.doesNotThrow(() => checkStatusChange({ id: 4, claimed_by: "reviewer" }, "done", "reviewer", true));
    assert.doesNotThrow(() => checkStatusChange(free, "done", "reviewer", true));
  });
});

describe("merge_task", () => {
  /** One MCP tool call as an agent run (the default agents in agents/: dev may not merge). */
  async function call(agent: string, name: string, args: unknown) {
    const req = new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const res = await handleMcp(req, { kind: "run", agent, role: agent, run_id: 1 });
    return (await res.json()).result as { isError?: boolean; content: { text: string }[] };
  }

  test("a refused request is told to the agent and recorded in the thread with its reason", async () => {
    const t = board.createTask({ title: "Ship it", status: "review" });
    const r = await call("dev", "merge_task", { id: t.id });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /dev may not merge/);
    assert.match(board.getTask(t.id).messages.at(-1)!.body, /^Refused dev's merge request: dev may not merge/);
  });
});

describe("list_findings", () => {
  test("lists findings without their fingerprints", async () => {
    const { importFindings } = await import("./findings.ts");
    const report = JSON.stringify([
      { "template-id": "git-config", info: { name: "Git config exposed", severity: "medium" }, "matched-at": "http://localhost:3000/.git/config" },
    ]);
    importFindings({ report });
    const req = new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_findings", arguments: { state: "open" } } }),
    });
    const res = await handleMcp(req, { kind: "run", agent: "triage", role: "triage", run_id: 1 });
    const out = JSON.parse(((await res.json()).result as { content: { text: string }[] }).content[0].text);
    assert.equal(out.length, 1);
    assert.equal(out[0].tool, "nuclei");
    assert.equal(out[0].state, "open");
    assert.equal("fingerprint" in out[0], false);
  });
});
