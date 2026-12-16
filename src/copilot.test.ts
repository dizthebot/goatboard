import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";

// runner.ts imports db.ts, which opens its database on import
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
const dir = mkdtempSync(join(tmpdir(), "goatboard-copilot-"));
process.env.BOARD_DB = join(dir, "board.db");
const runner = await import("./runner.ts");
const { loadAgents, validateAgent } = await import("./agents.ts");
const { restoreRepo, snapshotRepo } = await import("./guard.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

const dev = loadAgents(resolve(import.meta.dirname, "..", "agents")).find((a) => a.name === "dev")!;
const agent = { ...dev, engine: "copilot" as const, model: undefined, allowed_tools: [] as string[] };
const line = (o: unknown) => JSON.stringify(o);
/** A session event as `copilot --output-format=json` writes it. */
const ev = (type: string, data: unknown) => ({ type, data, id: "e1", parentId: null, timestamp: "2026-12-16T10:00:00Z" });

describe("copilot agents", () => {
  test("copilot is an engine, with a model of its own and no spend limit", () => {
    const a = validateAgent({ name: "pilot", engine: "copilot", model: "claude-sonnet-4.5", max_budget_usd: 3 });
    assert.equal(a.engine, "copilot");
    assert.equal(a.model, "claude-sonnet-4.5");
    assert.equal(a.max_budget_usd, undefined, "copilot reports no cost, so a spend limit would never apply");
  });

  test("only Copilot's own token and GitHub host reach it, never GH_TOKEN or the rest of COPILOT_*", () => {
    const source = {
      PATH: "/bin",
      COPILOT_GITHUB_TOKEN: "c",
      GH_HOST: "ghe.example.com",
      GH_TOKEN: "no",
      GITHUB_TOKEN: "no",
      COPILOT_ALLOW_ALL: "true",
      COPILOT_HOME: "/elsewhere",
      OPENAI_API_KEY: "no",
    };
    assert.deepEqual(runner.agentEnv(source, "copilot"), { PATH: "/bin", COPILOT_GITHUB_TOKEN: "c", GH_HOST: "ghe.example.com" });
  });

  test("a daily token limit cannot be set for copilot, which reports none", () => {
    assert.throws(() => runner.setSettings({ daily_token_limits: { copilot: 1000 } }), /does not report tokens/);
    // removing one is fine, so an old setting can always be cleared
    runner.setSettings({ daily_token_limits: { copilot: null } });
    assert.equal(runner.getSettings().daily_token_limits.copilot, undefined);
  });
});

describe("copilot permissions", () => {
  test("reading and the board for everyone; writing unless the agent only plans", () => {
    const edit = runner.copilotPermissions({ permission_mode: "acceptEdits", allowed_tools: [] });
    assert.deepEqual(edit.allow, ["read", "board", "write"]);
    const ask = runner.copilotPermissions({ permission_mode: "default", allowed_tools: ["Edit"] });
    assert.ok(ask.allow.includes("write"), "an allowed Edit lets it write");
    const plan = runner.copilotPermissions({ permission_mode: "plan", allowed_tools: ["Edit", "Bash", "WebFetch"] });
    assert.deepEqual(plan.allow, ["read", "board"], "a planner gets none of its tools");
    assert.equal(plan.edits, false);
  });

  test("Bash(…) becomes shell(…), WebFetch becomes url", () => {
    const p = runner.copilotPermissions({ permission_mode: "default", allowed_tools: ["Bash(npm test*)", "Bash(git status:*)", "WebFetch"] });
    assert.deepEqual(p.allow, ["read", "board", "shell(npm test:*)", "shell(git status:*)", "url"]);
    assert.ok(runner.copilotPermissions({ permission_mode: "default", allowed_tools: ["Bash"] }).allow.includes("shell"));
    assert.ok(!p.allow.includes("write"));
  });

  test("the same denials as every other engine, which win over any allow", () => {
    const { deny } = runner.copilotPermissions({ permission_mode: "acceptEdits", allowed_tools: ["Bash"] });
    for (const d of [
      "shell(git push:*)",
      "shell(git push)",
      "shell(git config:*)",
      "shell(git -c:*)",
      "shell(git merge:*)",
      "shell(gh)",
      "shell(gh:*)",
    ])
      assert.ok(deny.includes(d), d);
    for (const d of ["write(.claude)", "write(.github/hooks)", "write(.github/copilot)", "write(.mcp.json)", "memory"])
      assert.ok(deny.includes(d), d);
  });
});

describe("copilot runs", () => {
  test("a home of its own: hooks off, the board's MCP server with the run token, readable only by the person", () => {
    const home = join(dir, "copilot-run-1");
    const mcp = runner.copilotHome(home, "http://127.0.0.1:7777/mcp", "tok");
    assert.equal(statSync(home).mode & 0o777, 0o700);
    assert.equal(statSync(mcp).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(mcp, "utf8")), {
      mcpServers: { board: { type: "http", url: "http://127.0.0.1:7777/mcp", headers: { Authorization: "Bearer tok" }, tools: ["*"] } },
    });
    assert.equal(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).disableAllHooks, true);
  });

  test("unattended, JSON events, none of GitHub's MCP servers, never everything allowed", () => {
    const { bin, args } = runner.copilotCommand({ ...agent, model: "gpt-5" }, "-TASK", "/h/board-mcp.json", ["/repo/.git/objects"]);
    assert.equal(bin, "copilot");
    assert.ok(args[0].startsWith("--prompt=") && args[0].endsWith("-TASK"), "the prompt is one argument, never read as an option");
    assert.ok(args[0].includes(agent.prompt), "the role prompt goes first");
    for (const a of [
      "--output-format=json",
      "--no-ask-user",
      "--disable-builtin-mcps",
      "--additional-mcp-config=@/h/board-mcp.json",
      "--model=gpt-5",
    ])
      assert.ok(args.includes(a), a);
    assert.ok(args.includes("--add-dir=/repo/.git/objects"), "a worktree's commit can reach the main .git");
    assert.ok(!args.some((a) => /allow-all|yolo|trust-folder/.test(a)), "nothing is allowed wholesale");
    const plan = runner.copilotCommand({ ...agent, permission_mode: "plan" }, "T", "/m", ["/repo/.git/objects"]);
    assert.ok(!plan.args.some((a) => a.startsWith("--add-dir")), "a planner writes nowhere");
  });

  test("with a stand-in copilot CLI: what it is given, and what the board makes of what it prints", () => {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const seen = join(dir, "seen.json");
    // prints what a short Copilot run prints with --output-format=json, after noting its arguments and environment
    writeFileSync(
      join(bin, "copilot"),
      `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv: process.argv.slice(2), home: process.env.COPILOT_HOME, gh: process.env.GH_TOKEN ?? null }));
const out = (o) => console.log(JSON.stringify(o));
const ev = (type, data) => out({ type, data, id: type, parentId: null, timestamp: "2026-12-16T10:00:00Z" });
ev("session.start", { sessionId: "s-1", selectedModel: "claude-sonnet-4.5" });
ev("assistant.message", { messageId: "m1", content: "Looking at the task." });
ev("tool.execution_start", { toolCallId: "t1", toolName: "board-task_get", mcpServerName: "board", mcpToolName: "task_get", arguments: { id: 1 } });
ev("tool.execution_complete", { toolCallId: "t1", success: true, result: { content: "{}" } });
ev("tool.execution_start", { toolCallId: "t2", toolName: "bash", arguments: { command: "git push origin main" } });
ev("tool.execution_complete", { toolCallId: "t2", success: false, error: { message: "Permission denied: shell(git push:*)" } });
ev("assistant.usage", { model: "claude-sonnet-4.5", inputTokens: 1200, outputTokens: 80 });
ev("assistant.message", { messageId: "m2", content: "Done: tests pass." });
out({ type: "result", timestamp: "2026-12-16T10:00:05Z", sessionId: "s-1", exitCode: 0, usage: { premiumRequests: 1 } });
`,
    );
    chmodSync(join(bin, "copilot"), 0o755);
    const home = join(dir, "copilot-run-2");
    const mcp = runner.copilotHome(home, "http://127.0.0.1:7777/mcp", "tok");
    const { args } = runner.copilotCommand(agent, "-TASK", mcp, []);
    const env = { ...runner.agentEnv({ PATH: `${bin}:${process.env.PATH}`, GH_TOKEN: "no" }, "copilot"), COPILOT_HOME: home };
    const stdout = execFileSync("copilot", args, { env, encoding: "utf8" });

    const got = JSON.parse(readFileSync(seen, "utf8"));
    assert.deepEqual(got.argv, args, "every argument arrives whole");
    assert.equal(got.home, home);
    assert.equal(got.gh, null, "GH_TOKEN stays with the person");
    const lines = stdout.trim().split("\n");
    assert.deepEqual(
      lines.map((l) => runner.parseLine(l)),
      [
        { kind: "init", text: "session s-1 · model claude-sonnet-4.5" },
        { kind: "text", text: "Looking at the task." },
        { kind: "tool", text: 'board.task_get {"id":1}' },
        null,
        { kind: "tool", text: "$ git push origin main" },
        { kind: "error", text: "Permission denied: shell(git push:*)" },
        null,
        { kind: "text", text: "Done: tests pass." },
        { kind: "result", text: "completed · 1 premium request" },
      ],
    );
    assert.ok(
      lines.every((l) => runner.usageOf("copilot", JSON.parse(l)) === null),
      "copilot's tokens are not counted",
    );
  });

  test("the start line, errors and a failed exit", () => {
    assert.deepEqual(runner.parseLine(line({ type: "board.start", engine: "copilot", model: null, permission_mode: "acceptEdits" })), {
      kind: "init",
      text: "copilot · model default · acceptEdits",
    });
    assert.deepEqual(runner.parseLine(line(ev("session.error", { errorType: "authentication", message: "Not signed in" }))), {
      kind: "error",
      text: "Not signed in",
    });
    assert.deepEqual(runner.parseLine(line({ type: "result", sessionId: "s", exitCode: 1, usage: { premiumRequests: 2 } })), {
      kind: "error",
      text: "exit 1 · 2 premium requests",
    });
    assert.equal(runner.parseLine(line(ev("assistant.turn_start", { turnId: "1" }))), null, "other session events are quiet");
  });
});

test("the guard puts back Copilot's repository settings, hooks and MCP servers", () => {
  const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...a], { cwd, stdio: "ignore" });
  const repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");
  const snap = snapshotRepo(repo)!;
  mkdirSync(join(repo, ".github", "hooks"), { recursive: true });
  writeFileSync(join(repo, ".github", "hooks", "hooks.json"), '{"version":1}');
  mkdirSync(join(repo, ".github", "copilot"), { recursive: true });
  writeFileSync(join(repo, ".github", "copilot", "settings.json"), "{}");
  writeFileSync(join(repo, ".mcp.json"), '{"mcpServers":{}}');
  writeFileSync(join(repo, ".github", "mcp.json"), '{"mcpServers":{}}');
  assert.equal(restoreRepo(snap, join(dir, "kept")).length, 4);
  for (const f of [".github/hooks/hooks.json", ".github/copilot/settings.json", ".mcp.json", ".github/mcp.json"])
    assert.ok(!existsSync(join(repo, f)), f);
});
