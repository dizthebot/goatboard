import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";

// git's hook variables would point the commands below at the repository being committed (see runner.test.ts)
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
const dir = mkdtempSync(join(tmpdir(), "goatboard-gate-"));
process.env.BOARD_DB = join(dir, "board.db");
// agents of their own: a usual reviewer and a security reviewer
const agentsDir = join(dir, "agents");
mkdirSync(agentsDir);
const agentFile = (name: string, extra: string) =>
  writeFileSync(join(agentsDir, `${name}.md`), `---\nname: ${name}\npicks: review\n${extra}---\nReview.\n`);
agentFile("reviewer", "");
agentFile("secreview", "scope: findings\n");
process.env.BOARD_AGENTS_DIR = agentsDir;

const board = await import("./db.ts");
const gate = await import("./gate.ts");
const { handleMcp } = await import("./mcp.ts");
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "pipe" });

/** A repository whose board/task-N branch changes the given files. */
function repoWithBranch(taskId: number, files: string[]) {
  const repo = mkdtempSync(join(dir, "repo-"));
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "checkout", "-q", "-b", `board/task-${taskId}`);
  for (const f of files) {
    mkdirSync(join(repo, f, ".."), { recursive: true });
    writeFileSync(join(repo, f), "x\n");
  }
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "change");
  git(repo, "checkout", "-q", "main");
  return repo;
}

/** A top-level task in review on a branch that changes these files, with the gate checked as the runner does. */
function reviewTask(files: string[]) {
  const t = board.createTask({ title: "change", status: "in_progress" });
  board.updateTask(t.id, { workdir: repoWithBranch(t.id, files) });
  board.updateTask(t.id, { status: "review" });
  gate.checkGate(t.id);
  return board.getTask(t.id);
}

function reset() {
  for (const t of board.listTasks()) if (!t.parent_id) board.deleteTask(t.id);
  board.setSetting("runner", { security_gate: true });
}

describe("sensitive files", () => {
  test("the default globs catch auth, secrets, CI, containers, infrastructure and dependencies", () => {
    const files = [
      "src/auth/login.ts",
      "lib/session.py",
      ".env.production",
      ".github/workflows/ci.yml",
      "Dockerfile",
      "infra/main.tf",
      "package.json",
      "web/package-lock.json",
      "go.sum",
      "src/routes/hello.ts",
      "docs/index.md",
    ];
    assert.deepEqual(gate.sensitiveFiles(files, gate.DEFAULT_SENSITIVE_PATHS), files.slice(0, 9));
  });
});

describe("the security gate", () => {
  beforeEach(reset);

  test("off, or on a branch with nothing sensitive, it does nothing", () => {
    assert.equal(reviewTask(["src/routes/hello.ts"]).sensitive, null);
    board.setSetting("runner", { security_gate: false });
    assert.equal(reviewTask(["src/auth/login.ts"]).sensitive, null);
  });

  test("a sensitive branch needs two keys from two reviewers, the usual one first", () => {
    const t = reviewTask(["src/auth/login.ts", "README2.md"]);
    assert.deepEqual(JSON.parse(t.sensitive ?? "[]"), ["src/auth/login.ts"]);
    assert.match(t.messages.at(-1)?.body ?? "", /Security gate/);

    // the reviewer claims it and approves: its key, then the task waits, unclaimed, for the security reviewer
    assert.equal(board.claimTask("reviewer", { from: "review" })?.id, t.id);
    const first = gate.approve(t.id, "reviewer");
    assert.equal(first.pass, false);
    const waiting = board.getTask(t.id);
    assert.equal(waiting.status, "review");
    assert.equal(waiting.claimed_by, null);
    assert.equal(waiting.approved_by, "reviewer");

    // only a security reviewer may take it now
    assert.equal(board.claimTask("reviewer", { from: "review" }), null);
    assert.equal(board.claimTask("secreview", { from: "review", findings: "only", security_reviewer: true })?.id, t.id);
    assert.equal(gate.approve(t.id, "secreview").pass, true);
  });

  test("one reviewer cannot give both keys", () => {
    const t = reviewTask(["src/auth/login.ts"]);
    board.db.prepare("UPDATE tasks SET sec_approved_by = 'reviewer' WHERE id = ?").run(t.id);
    assert.throws(() => gate.approve(t.id, "reviewer"), /two different reviewers/);
  });

  test("without a security reviewer agent, the person gives the second key from Needs you", () => {
    rmSync(join(agentsDir, "secreview.md"));
    try {
      const t = reviewTask(["infra/main.tf"]);
      gate.approve(t.id, "reviewer");
      assert.match(board.getTask(t.id).messages.at(-1)?.body ?? "", /@human/);
      assert.ok(board.needsYou().some((m) => m.task_id === t.id));
      assert.equal(gate.approveAsPerson(t.id).status, "done");
    } finally {
      agentFile("secreview", "scope: findings\n");
    }
  });

  test("sending it back clears the keys", () => {
    const t = reviewTask(["package.json"]);
    gate.approve(t.id, "reviewer");
    board.updateTask(t.id, { status: "todo" });
    assert.equal(board.getTask(t.id).approved_by, null);
  });

  test("an agent setting it done through MCP gets the gate's answer, not an error", async () => {
    const t = reviewTask(["src/auth/login.ts"]);
    board.claimTask("reviewer", { from: "review" });
    const req = new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "update_task", arguments: { id: t.id, status: "done", note: "looks right" } },
      }),
    });
    const res = (await (await handleMcp(req, { kind: "run", agent: "reviewer", role: "reviewer", run_id: 1 })).json()).result;
    assert.equal(res.isError, undefined);
    assert.match(res.content[0].text, /waits for a security review/);
    assert.equal(board.getTask(t.id).status, "review");
  });
});
