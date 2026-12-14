import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, beforeEach, describe, test } from "node:test";
import type { BoardEvent, Status } from "./db.ts";

// db.ts opens its database on import: point it at a throwaway file first.
const dir = mkdtempSync(join(tmpdir(), "agent-board-test-"));
process.env.BOARD_DB = join(dir, "board.db");
const board = await import("./db.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

/** Every test starts from an empty board. */
function reset() {
  for (const t of board.listTasks()) if (!t.parent_id) board.deleteTask(t.id);
}

describe("tasks", () => {
  beforeEach(reset);

  test("createTask defaults to todo and records who created it", () => {
    const t = board.createTask({ title: "  write docs  " }, "planner");
    assert.equal(t.title, "write docs");
    assert.equal(t.status, "todo");
    assert.equal(t.created_by, "planner");
  });

  test("createTask rejects an empty title and an unknown status", () => {
    assert.throws(() => board.createTask({ title: " " }), /title is required/);
    assert.throws(() => board.createTask({ title: "x", status: "nope" as Status }), /invalid status/);
  });

  test("a status change is written to the thread with its note", () => {
    const t = board.createTask({ title: "x" });
    board.updateTask(t.id, { status: "blocked" }, "dev", "need a decision");
    const last = board.getTask(t.id).messages.at(-1)!;
    assert.equal(last.kind, "status");
    assert.equal(last.body, "todo → blocked: need a decision");
  });

  test("deleteTask removes the whole subtree", () => {
    const parent = board.createTask({ title: "parent" });
    const child = board.createTask({ title: "child", parent_id: parent.id });
    board.createTask({ title: "grandchild", parent_id: child.id });
    assert.deepEqual(board.subtreeIds(parent.id).length, 3);
    board.deleteTask(parent.id);
    assert.equal(board.listTasks().length, 0);
  });
});

describe("claiming", () => {
  beforeEach(reset);

  test("a task can only be claimed once", () => {
    const t = board.createTask({ title: "x" });
    assert.equal(board.claimTask("dev")?.id, t.id);
    assert.equal(board.claimTask("dev2"), null);
    const claimed = board.getTask(t.id);
    assert.equal(claimed.status, "in_progress");
    assert.equal(claimed.claimed_by, "dev");
  });

  test("a task waits for its dependencies", () => {
    const first = board.createTask({ title: "first" });
    const second = board.createTask({ title: "second", depends_on: [first.id] });
    assert.equal(board.claimTask("a")?.id, first.id);
    assert.equal(board.claimTask("b"), null, "second is blocked by first");
    board.updateTask(first.id, { status: "done" }, "a");
    assert.equal(board.claimTask("b")?.id, second.id);
  });

  test("assigned tasks go to their agent or role, and come first", () => {
    board.createTask({ title: "anyone" });
    const mine = board.createTask({ title: "for dev", assignee: "dev" });
    assert.equal(board.claimTask("reviewer", { unassigned: false }), null);
    assert.equal(board.claimTask("dev-1", { role: "dev" })?.id, mine.id);
  });

  test("an explicit claim explains why it failed", () => {
    const t = board.createTask({ title: "x", assignee: "dev" });
    assert.throws(() => board.claimTask("reviewer", { taskId: t.id }), /not claimable/);
    assert.throws(() => board.claimTask("dev", { taskId: 9999 }), /not found/);
  });

  test("higher priority is claimed first", () => {
    board.createTask({ title: "low" });
    const urgent = board.createTask({ title: "urgent", priority: 3 });
    assert.equal(board.claimTask("dev")?.id, urgent.id);
  });

  test("a review claim keeps the task in review", () => {
    const t = board.createTask({ title: "x", status: "review", assignee: "dev" });
    const claimed = board.claimTask("reviewer", { from: "review" });
    assert.equal(claimed?.id, t.id);
    assert.equal(claimed?.status, "review");
    assert.equal(claimed?.claimed_by, "reviewer");
  });

  test("moving a task out of in_progress releases the claim", () => {
    const t = board.createTask({ title: "x" });
    board.claimTask("dev");
    board.updateTask(t.id, { status: "review" }, "dev");
    assert.equal(board.getTask(t.id).claimed_by, null);
  });

  test("an expired lease sends the task back to todo", () => {
    const t = board.createTask({ title: "x" });
    board.claimTask("dev");
    // heartbeat only accepts the claimer
    assert.throws(() => board.heartbeat(t.id, "someone-else"), /not claimed by/);
    expireLeases();
    assert.equal(board.reapExpiredLeases(), 1);
    const back = board.getTask(t.id);
    assert.equal(back.status, "todo");
    assert.equal(back.claimed_by, null);
  });

  test("releaseTask counts attempts and gives up into blocked", () => {
    const t = board.createTask({ title: "x" });
    for (let i = 1; i <= 2; i++) {
      board.claimTask("dev");
      board.releaseTask(t.id, "dev", "run ended", { countAttempt: true, maxAttempts: 2 });
    }
    const after = board.getTask(t.id);
    assert.equal(after.attempts, 2);
    assert.equal(after.status, "blocked");
  });
});

describe("subtasks", () => {
  beforeEach(reset);

  test("the parent moves to review when its last subtask is done", () => {
    const parent = board.createTask({ title: "feature" });
    const a = board.createTask({ title: "a", parent_id: parent.id });
    const b = board.createTask({ title: "b", parent_id: parent.id });
    board.updateTask(parent.id, { status: "blocked" }, "planner", "waiting for subtasks");
    board.updateTask(a.id, { status: "done" }, "dev");
    assert.equal(board.getTask(parent.id).status, "blocked");
    board.updateTask(b.id, { status: "done" }, "dev");
    assert.equal(board.getTask(parent.id).status, "review");
  });
});

describe("messages", () => {
  beforeEach(reset);

  test("mentions wake the mentioned agents once and reach their inbox", () => {
    const t = board.createTask({ title: "x" });
    board.addMessage(t.id, "dev", "@reviewer @reviewer and @human, have a look");
    const wake = board.nextWakeup("reviewer");
    assert.equal(wake?.task_id, t.id);
    board.consumeWakeups("reviewer", t.id);
    assert.equal(board.nextWakeup("reviewer"), undefined);
    assert.equal(board.inbox("human").length, 1);
    assert.equal(board.inbox("dev").length, 0, "you are not mentioned by yourself");
  });

  test("an empty message is rejected", () => {
    const t = board.createTask({ title: "x" });
    assert.throws(() => board.addMessage(t.id, "dev", "   "), /body is required/);
  });
});

describe("events", () => {
  beforeEach(reset);

  test("every change is published on the bus", () => {
    const seen: string[] = [];
    const on = (e: BoardEvent) => seen.push(e.type);
    board.bus.on("event", on);
    const t = board.createTask({ title: "x" });
    board.claimTask("dev");
    board.addMessage(t.id, "dev", "hi");
    board.bus.off("event", on);
    assert.deepEqual(seen, ["task.created", "task.claimed", "message.created"]);
  });
});

/** Leases last 10 minutes: move every one into the past through a second connection. */
function expireLeases() {
  const db = new DatabaseSync(process.env.BOARD_DB!);
  db.prepare("UPDATE tasks SET lease_until = 1 WHERE claimed_by IS NOT NULL").run();
  db.close();
}
