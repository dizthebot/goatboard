import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

// mcp.ts imports db.ts, which opens its database on import.
const dir = mkdtempSync(join(tmpdir(), "agent-board-mcp-"));
process.env.BOARD_DB = join(dir, "board.db");
const { checkStatusChange } = await import("./mcp.ts");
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
