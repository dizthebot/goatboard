import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import type { BoardEvent } from "./db.ts";

// runner.ts imports db.ts, which opens its database on import; agents of their own, one per engine
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
const dir = mkdtempSync(join(tmpdir(), "goatboard-tokens-"));
process.env.BOARD_DB = join(dir, "board.db");
const agentsDir = join(dir, "agents");
mkdirSync(agentsDir);
process.env.BOARD_AGENTS_DIR = agentsDir;
const agentFile = (name: string, engine: string, extra = "") =>
  writeFileSync(join(agentsDir, `${name}.md`), `---\nname: ${name}\nengine: ${engine}\npicks: todo\n${extra}---\nWork.\n`);
agentFile("cx", "codex");
agentFile("gm", "gemini");

const runner = await import("./runner.ts");
const board = await import("./db.ts");
const notify = await import("./notify.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

const t = board.createTask({ title: "Somewhere for runs" });
/** A finished run of `engine` today that used `tin` tokens in and `tout` out. */
const usedToday = (engine: string, tin: number, tout: number) => {
  const r = board.createRun({ task_id: t.id, agent: "x", kind: "work", workdir: dir, log_path: join(dir, "x.log"), session_id: "s", engine });
  board.updateRun(r.id, { status: "done", tokens_in: tin, tokens_out: tout });
  return r;
};

describe("what an engine reports", () => {
  test("each engine's usage, in with the cached part, out with reasoning", () => {
    assert.deepEqual(
      runner.usageOf("claude", {
        type: "result",
        subtype: "success",
        total_cost_usd: 0.1,
        usage: { input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 40 },
      }),
      { mode: "set", in: 3210, out: 40 },
    );
    assert.deepEqual(
      runner.usageOf("codex", { type: "turn.completed", usage: { input_tokens: 1200, cached_input_tokens: 1000, output_tokens: 80 } }),
      {
        mode: "add",
        in: 1200,
        out: 80,
      },
    );
    assert.deepEqual(
      runner.usageOf("gemini", { type: "result", status: "success", stats: { input_tokens: 700, output_tokens: 140, tool_calls: 6 } }),
      {
        mode: "set",
        in: 700,
        out: 140,
      },
    );
    assert.deepEqual(
      runner.usageOf("opencode", {
        type: "step_finish",
        sessionID: "s",
        part: { reason: "tool-calls", tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 900, write: 50 } }, cost: 0 },
      }),
      { mode: "add", in: 1050, out: 25 },
    );
  });

  test("only the engine's own events, and never a negative or made-up number", () => {
    assert.equal(runner.usageOf("codex", { type: "result", usage: { input_tokens: 5 } }), null, "a claude line from a codex run");
    assert.equal(runner.usageOf("gemini", { type: "result", subtype: "success", stats: {} })?.in ?? null, null);
    assert.equal(
      runner.usageOf("claude", { type: "assistant", message: { usage: { input_tokens: 5 } } }),
      null,
      "per message: counted once, at the end",
    );
    assert.deepEqual(runner.usageOf("codex", { type: "turn.completed", usage: { input_tokens: -5, output_tokens: "9" } }), {
      mode: "add",
      in: 0,
      out: 0,
    });
  });
});

describe("daily token limits", () => {
  beforeEach(() => runner.setSettings({ daily_token_limits: { claude: null, codex: null, gemini: null, opencode: null } }));

  test("set per engine, merged, null removes one; only known engines and sane numbers", () => {
    assert.deepEqual(runner.getSettings().daily_token_limits, {});
    assert.deepEqual(runner.setSettings({ daily_token_limits: { codex: 2_000_000 } }).daily_token_limits, { codex: 2_000_000 });
    assert.deepEqual(runner.setSettings({ daily_token_limits: { gemini: 500.4 } }).daily_token_limits, { codex: 2_000_000, gemini: 500 });
    assert.deepEqual(runner.setSettings({ daily_token_limits: { codex: null } }).daily_token_limits, { gemini: 500 });
    assert.throws(() => runner.setSettings({ daily_token_limits: { cursor: 5 } as never }), /unknown engine cursor/);
    assert.throws(() => runner.setSettings({ daily_token_limits: { codex: -1 } }), /from 0 to/);
    assert.throws(() => runner.setSettings({ daily_token_limits: { codex: "lots" } as never }), /from 0 to/);
    assert.throws(() => runner.setSettings({ daily_token_limits: [] as never }), /must be an object/);
  });

  test("today's tokens per engine; an engine at its limit is reached, the others are not", () => {
    const before = board.tokensToday().codex ?? { in: 0, out: 0 };
    usedToday("codex", 900, 100);
    usedToday("gemini", 10, 5);
    const r = board.createRun({ task_id: t.id, agent: "x", kind: "work", workdir: dir, log_path: join(dir, "y.log"), session_id: "s" });
    board.updateRun(r.id, { status: "done", tokens_in: 1e6 });
    const today = board.tokensToday();
    assert.deepEqual(today.codex, { in: before.in + 900, out: before.out + 100 });
    assert.deepEqual(Object.keys(today).sort(), ["codex", "gemini"], "runs without an engine are not counted");

    assert.equal(runner.tokenLimitReached("codex"), null, "no limit");
    runner.setSettings({ daily_token_limits: { codex: before.in + before.out + 1000, gemini: 1_000_000 } });
    assert.deepEqual(runner.tokenLimitReached("codex"), { used: before.in + before.out + 1000, limit: before.in + before.out + 1000 });
    assert.equal(runner.tokenLimitReached("gemini"), null);
    runner.setSettings({ daily_token_limits: { claude: 0 } });
    assert.deepEqual(runner.tokenLimitReached("claude"), { used: 0, limit: 0 }, "0 stops the engine for today");
  });

  test("the runner starts nothing on an engine past its limit, says so once, and the API shows today's tokens", () => {
    usedToday("codex", 5000, 0);
    runner.setSettings({ enabled: true, daily_budget_usd: 1000, daily_token_limits: { codex: 10, gemini: 10 } });
    usedToday("gemini", 50, 0);
    runner.getAgents();
    // a task for each agent: they would start if their engines were under their limits
    board.createTask({ title: "for codex", status: "todo", assignee: "cx" });
    board.createTask({ title: "for gemini", status: "todo", assignee: "gm" });
    const seen: BoardEvent[] = [];
    const on = (e: BoardEvent) => e.type === "runner.token_limit_reached" && seen.push(e);
    board.bus.on("event", on);
    try {
      runner.tick();
      runner.tick();
    } finally {
      board.bus.off("event", on);
      runner.setSettings({ enabled: false });
    }
    assert.deepEqual(runner.liveRuns(), []);
    assert.deepEqual(seen.map((e) => (e.payload as { engine: string }).engine).sort(), ["codex", "gemini"], "once per engine, not once per tick");
    const state = runner.runnerState();
    assert.ok(state.tokens_today.codex.in >= 5000);
    assert.deepEqual(state.daily_token_limits, { codex: 10, gemini: 10 });
  });

  test("reaching a limit is a budget notification", () => {
    const n = notify.classify({
      id: 1,
      type: "runner.token_limit_reached",
      task_id: null,
      actor: "system",
      payload: { engine: "codex", used: 2_000_100, limit: 2_000_000 },
      created_at: Date.now(),
    })!;
    assert.equal(n.kind, "budget");
    assert.equal(n.engine, "codex");
    assert.match(n.text, /^codex reached its daily token limit \(2000100 of 2000000\)/);
  });
});
