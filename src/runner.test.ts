import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";

// runner.ts imports db.ts, which opens its database on import.
const dir = mkdtempSync(join(tmpdir(), "agent-board-test-"));
process.env.BOARD_DB = join(dir, "board.db");
const { agentEnv, parseLine } = await import("./runner.ts");
const { loadAgents } = await import("./agents.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

const line = (o: unknown) => JSON.stringify(o);

describe("parseLine (claude stream-json → log lines)", () => {
  test("init, text, tool use and result", () => {
    assert.deepEqual(parseLine(line({ type: "system", subtype: "init", session_id: "s1", model: "sonnet" })), {
      kind: "init",
      text: "session s1 · model sonnet",
    });
    assert.deepEqual(parseLine(line({ type: "assistant", message: { content: [{ type: "text", text: " hello " }] } })), {
      kind: "text",
      text: "hello",
    });
    assert.deepEqual(
      parseLine(line({ type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__board__comment", input: { task_id: 1 } }] } })),
      { kind: "tool", text: 'board.comment {"task_id":1}' },
    );
    assert.deepEqual(parseLine(line({ type: "result", subtype: "success", total_cost_usd: 0.0812, num_turns: 7, result: "done" })), {
      kind: "result",
      text: "success · $0.081 · 7 turns\ndone",
    });
  });

  test("long tool input is truncated", () => {
    const parsed = parseLine(
      line({ type: "assistant", message: { content: [{ type: "tool_use", name: "Write", input: { s: "x".repeat(1000) } }] } }),
    );
    assert.equal(parsed?.kind, "tool");
    assert.ok(parsed!.text.endsWith("…"));
    assert.ok(parsed!.text.length < 340);
  });

  test("tool errors and failed results are errors", () => {
    assert.equal(
      parseLine(line({ type: "user", message: { content: [{ type: "tool_result", is_error: true, content: "denied" }] } }))?.kind,
      "error",
    );
    assert.equal(parseLine(line({ type: "result", subtype: "error_max_turns", is_error: true }))?.kind, "error");
  });

  test("noise is skipped and non-JSON is kept as stderr", () => {
    assert.equal(parseLine(line({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } })), null);
    assert.equal(parseLine(line({ type: "assistant", message: { content: [{ type: "text", text: "   " }] } })), null);
    assert.equal(parseLine(""), null);
    assert.deepEqual(parseLine("Error: boom"), { kind: "stderr", text: "Error: boom" });
  });

  test("malformed output from an agent never throws", () => {
    const odd = [
      "null",
      "42",
      '"text"',
      line({ type: "assistant", message: { content: [null, { type: "text", text: 5 }] } }),
      line({ type: "assistant", message: { content: [{ type: "tool_use", name: 7 }] } }),
      line({ type: "result", total_cost_usd: "free" }),
      line({ type: "user", message: { content: "not a list" } }),
      line({ type: "stderr", text: { nested: true } }),
    ];
    for (const l of odd) assert.doesNotThrow(() => parseLine(l), l);
  });
});

describe("agentEnv", () => {
  test("keeps what agents need and drops other secrets", () => {
    const env = agentEnv({
      PATH: "/bin",
      HOME: "/home/me",
      LC_ALL: "C",
      ANTHROPIC_API_KEY: "sk-test",
      GITHUB_TOKEN: "ghp_test",
      AWS_SECRET_ACCESS_KEY: "aws",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      MY_VAR: "kept",
      BOARD_AGENT_ENV: "MY_VAR, OTHER",
    });
    assert.deepEqual(Object.keys(env).sort(), ["ANTHROPIC_API_KEY", "HOME", "LC_ALL", "MY_VAR", "PATH"]);
  });
});

describe("loadAgents", () => {
  test("the agents shipped in agents/ are valid", () => {
    const agents = loadAgents(resolve(import.meta.dirname, "../agents"));
    const byName = new Map(agents.map((a) => [a.name, a]));
    assert.deepEqual([...byName.keys()].sort(), ["dev", "planner", "reviewer"]);
    assert.equal(byName.get("planner")?.unassigned, true);
    assert.equal(byName.get("reviewer")?.picks, "review");
    assert.equal(byName.get("dev")?.picks, "todo");
    for (const a of agents) {
      assert.ok(a.prompt.length > 0, `${a.name} has a role prompt`);
      assert.ok(a.timeout_min > 0);
    }
  });

  test("frontmatter defaults, lists and a broken file", () => {
    const agentsDir = join(dir, "agents");
    mkdirSync(agentsDir);
    writeFileSync(join(agentsDir, "a.md"), "---\nname: ab\nallowed_tools: Read, Bash(git *)\nenabled: false\n---\nDo things.\n");
    writeFileSync(join(agentsDir, "b.md"), "no frontmatter here\n");
    writeFileSync(join(agentsDir, "notes.txt"), "ignored");
    const agents = loadAgents(agentsDir);
    assert.equal(agents.length, 1, "the broken file is skipped");
    const [a] = agents;
    assert.equal(a.role, "ab", "role defaults to the name");
    assert.equal(a.picks, "todo");
    assert.equal(a.permission_mode, "acceptEdits");
    assert.deepEqual(a.allowed_tools, ["Read", "Bash(git *)"]);
    assert.equal(a.enabled, false);
    assert.equal(a.max_attempts, 3);
    assert.equal(a.prompt, "Do things.");
  });

  test("files edited by hand get the editor's checks", () => {
    const agentsDir = join(dir, "agents-hand");
    mkdirSync(agentsDir);
    const write = (name: string, fm: string) => writeFileSync(join(agentsDir, `${name}.md`), `---\nname: ${name}\n${fm}\n---\nDo things.\n`);
    write("bypass", "permission_mode: bypassPermissions");
    write("flags", "allowed_tools: Read, --dangerously-skip-permissions");
    write("nobudget", "max_budget_usd: 0");
    write("forever", "max_attempts: abc");
    write("fine", "allowed_tools: Read, Bash(npm test*), mcp__board");
    assert.deepEqual(
      loadAgents(agentsDir).map((a) => a.name),
      ["fine"],
    );
  });

  test("a missing directory means no agents", () => {
    assert.deepEqual(loadAgents(join(dir, "nope")), []);
  });
});
