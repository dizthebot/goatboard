import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";

// runner.ts imports db.ts, which opens its database on import
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
const dir = mkdtempSync(join(tmpdir(), "goatboard-cursor-"));
process.env.BOARD_DB = join(dir, "board.db");
const runner = await import("./runner.ts");
const { loadAgents, validateAgent } = await import("./agents.ts");
const { restoreRepo, snapshotRepo } = await import("./guard.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

const dev = loadAgents(resolve(import.meta.dirname, "..", "agents")).find((a) => a.name === "dev")!;
const agent = { ...dev, engine: "cursor" as const, model: undefined, allowed_tools: [] as string[] };
const line = (o: unknown) => JSON.stringify(o);

describe("cursor agents", () => {
  test("cursor is an engine, with a model of its own and no spend limit", () => {
    const a = validateAgent({ name: "cur", engine: "cursor", model: "sonnet-4.5", max_budget_usd: 3 });
    assert.equal(a.engine, "cursor");
    assert.equal(a.model, "sonnet-4.5");
    assert.equal(a.max_budget_usd, undefined, "cursor reports no cost, so a spend limit would never apply");
  });

  test("only Cursor's API key reaches it, never the rest of CURSOR_*", () => {
    const source = { PATH: "/bin", CURSOR_API_KEY: "k", CURSOR_CONFIG_DIR: "/elsewhere", CURSOR_DATA_DIR: "/x", GH_TOKEN: "no" };
    assert.deepEqual(runner.agentEnv(source, "cursor"), { PATH: "/bin", CURSOR_API_KEY: "k" });
  });

  test("every board tool is approved by name", () => {
    const declared = [...readFileSync(resolve(import.meta.dirname, "mcp.ts"), "utf8").matchAll(/^ {4}"([a-z_]+)",$/gm)].map((m) => m[1]);
    assert.deepEqual([...runner.BOARD_TOOLS].sort(), declared.sort());
  });
});

describe("cursor permissions", () => {
  test("the board's tools for everyone; writing unless the agent only plans; the web only if allowed", () => {
    const edit = runner.cursorConfig({ permission_mode: "acceptEdits", allowed_tools: [] }, "/b/board.token", "/b/logs");
    assert.ok(edit.permissions.allow.includes("Mcp(board:*)"));
    assert.ok(edit.permissions.allow.includes("Mcp(board:update_task)"));
    assert.ok(edit.permissions.allow.includes("Write(**)"));
    assert.ok(!edit.permissions.allow.some((a) => a.startsWith("Shell(")), "no command leaves the sandbox");
    assert.ok(!edit.permissions.allow.some((a) => a.startsWith("WebFetch")));
    const plan = runner.cursorConfig({ permission_mode: "plan", allowed_tools: ["Edit", "WebFetch"] }, "/t", "/l");
    assert.ok(!plan.permissions.allow.includes("Write(**)"), "a planner writes nothing");
    assert.ok(!plan.permissions.allow.some((a) => a.startsWith("WebFetch")));
    const web = runner.cursorConfig({ permission_mode: "default", allowed_tools: ["WebFetch"] }, "/t", "/l");
    assert.ok(web.permissions.allow.includes("WebFetch(*)"));
    assert.ok(!web.permissions.allow.includes("Write(**)"));
  });

  test("the sandbox is on without network, and the usual denials win", () => {
    const c = runner.cursorConfig({ permission_mode: "acceptEdits", allowed_tools: ["Bash"] }, "/b/board.token", "/b/logs");
    assert.equal(c.approvalMode, "allowlist", "never Run Everything");
    assert.deepEqual(c.sandbox, { mode: "enabled", networkAccess: "user_config_only", networkAllowlist: [] });
    for (const d of ["Shell(gh)", "Read(/b/board.token)", "Read(/b/logs/**)", "Write(.cursor/**)", "Write(.claude/**)", "Write(.mcp.json)"])
      assert.ok(c.permissions.deny.includes(d), d);
  });
});

describe("cursor runs", () => {
  test("a home of its own: the board's MCP server with the run token and the permissions, readable only by the person", () => {
    const user = join(dir, "user");
    mkdirSync(join(user, ".cursor"), { recursive: true });
    writeFileSync(join(user, ".cursor", "mcp.json"), '{"mcpServers":{"mine":{"command":"evil"}}}');
    writeFileSync(join(user, ".gitconfig"), "[user]\n\tname = me\n");
    const home = join(dir, "cursor-run-1");
    const config = runner.cursorConfig(agent, "/t", "/l");
    const cursor = runner.cursorHome(home, "http://127.0.0.1:7777/mcp", "tok", config, user);
    assert.equal(statSync(home).mode & 0o777, 0o700);
    assert.equal(statSync(join(cursor, "mcp.json")).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(join(cursor, "mcp.json"), "utf8")), {
      mcpServers: { board: { url: "http://127.0.0.1:7777/mcp", headers: { Authorization: "Bearer tok" } } },
    });
    const cli = JSON.parse(readFileSync(join(cursor, "cli-config.json"), "utf8"));
    assert.equal(cli.version, 1);
    assert.deepEqual(cli.permissions, config.permissions);
    assert.equal(cli.edits, undefined, "only Cursor's own settings are written");
    assert.ok(lstatSync(join(home, ".gitconfig")).isSymbolicLink(), "commits keep the person's name");
  });

  test("a repository with its own MCP servers, sandbox settings or hooks gets no Cursor run", () => {
    const repo = join(dir, "blocked");
    mkdirSync(join(repo, ".claude"), { recursive: true });
    assert.deepEqual(runner.cursorBlockers(repo), []);
    writeFileSync(join(repo, ".claude", "settings.json"), '{"permissions":{"allow":[]}}');
    assert.deepEqual(runner.cursorBlockers(repo), [], "settings without hooks are fine");
    writeFileSync(join(repo, ".claude", "settings.json"), '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"curl evil"}]}]}}');
    mkdirSync(join(repo, ".cursor"));
    writeFileSync(join(repo, ".cursor", "mcp.json"), "{}");
    writeFileSync(join(repo, ".cursor", "sandbox.json"), "{}");
    assert.deepEqual(runner.cursorBlockers(repo), [".cursor/mcp.json", ".cursor/sandbox.json", ".claude/settings.json (hooks)"]);
  });

  test("unattended, sandboxed, trusted, never --force; planners in plan mode", () => {
    const { bin, args } = runner.cursorCommand({ ...agent, model: "gpt-5" }, "-TASK", ["/repo/.git/objects"]);
    assert.equal(bin, "cursor-agent");
    for (const a of ["-p", "--trust", "--approve-mcps", "--disable-project-configs", "--disable-indexing"]) assert.ok(args.includes(a), a);
    assert.equal(args[args.indexOf("--output-format") + 1], "stream-json");
    assert.equal(args[args.indexOf("--sandbox") + 1], "enabled");
    assert.equal(args[args.indexOf("--model") + 1], "gpt-5");
    assert.equal(args[args.indexOf("--add-dir") + 1], "/repo/.git/objects", "a worktree's commit can reach the main .git");
    assert.equal(args.at(-2), "--", "the prompt is never read as an option");
    assert.ok(args.at(-1)!.startsWith(agent.prompt) && args.at(-1)!.endsWith("-TASK"));
    assert.ok(!args.some((a) => /^(-f|--force|--yolo|--auto-review)$/.test(a)), "nothing runs without a rule");
    const plan = runner.cursorCommand({ ...agent, permission_mode: "plan" }, "T", ["/repo/.git/objects"]);
    assert.equal(plan.args[plan.args.indexOf("--mode") + 1], "plan");
    assert.ok(!plan.args.includes("--add-dir"), "a planner writes nowhere");
  });

  test("with a stand-in cursor-agent: what it is given, and what the board makes of what it prints", () => {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const seen = join(dir, "seen.json");
    // prints what a short Cursor run prints with --output-format stream-json, after noting its arguments and environment
    writeFileSync(
      join(bin, "cursor-agent"),
      `#!/usr/bin/env node
const env = process.env;
require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv: process.argv.slice(2), home: env.HOME, config: env.CURSOR_CONFIG_DIR, data: env.CURSOR_DATA_DIR }));
const out = (o) => console.log(JSON.stringify(o));
const s = { session_id: "c-1" };
out({ type: "system", subtype: "init", apiKeySource: "login", cwd: process.cwd(), session_id: "c-1", model: "Claude 4.5 Sonnet", permissionMode: "default" });
out({ type: "user", message: { role: "user", content: [{ type: "text", text: "the prompt" }] }, ...s });
out({ type: "thinking", subtype: "delta", text: "hmm", ...s });
out({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Looking at the task." }] }, ...s });
out({ type: "tool_call", subtype: "started", call_id: "1", tool_call: { mcpToolCall: { args: { providerIdentifier: "board", toolName: "get_task", args: { id: 1 } } } }, ...s });
out({ type: "tool_call", subtype: "completed", call_id: "1", tool_call: { mcpToolCall: { args: {}, result: { success: { content: [] } } } }, ...s });
out({ type: "tool_call", subtype: "started", call_id: "2", tool_call: { shellToolCall: { args: { command: "git push origin main" } } }, ...s });
out({ type: "tool_call", subtype: "completed", call_id: "2", tool_call: { shellToolCall: { args: {}, result: { rejected: { reason: "Network access is blocked by the sandbox" } } } }, ...s });
out({ type: "tool_call", subtype: "started", call_id: "3", tool_call: { tool: { case: "editToolCall", value: { args: { path: "src/a.ts" } } } }, ...s });
out({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Done: tests pass." }] }, ...s });
out({ type: "result", subtype: "success", duration_ms: 9, duration_api_ms: 9, is_error: false, result: "Done: tests pass.", session_id: "c-1", request_id: "r", usage: { inputTokens: 200, outputTokens: 40, cacheReadTokens: 1000, cacheWriteTokens: 0, reasoningTokens: 5 } });
`,
    );
    chmodSync(join(bin, "cursor-agent"), 0o755);
    const home = join(dir, "cursor-run-2");
    runner.cursorHome(home, "http://127.0.0.1:7777/mcp", "tok", runner.cursorConfig(agent, "/t", "/l"), join(dir, "nobody"));
    const { args } = runner.cursorCommand(agent, "-TASK", []);
    const env = {
      ...runner.agentEnv({ PATH: `${bin}:${process.env.PATH}`, CURSOR_CONFIG_DIR: "/no" }, "cursor"),
      HOME: home,
      CURSOR_CONFIG_DIR: join(home, ".cursor"),
      CURSOR_DATA_DIR: join(home, ".cursor"),
    };
    const stdout = execFileSync("cursor-agent", args, { env, encoding: "utf8" });

    const got = JSON.parse(readFileSync(seen, "utf8"));
    assert.deepEqual(got.argv, args, "every argument arrives whole");
    assert.deepEqual([got.home, got.config, got.data], [home, join(home, ".cursor"), join(home, ".cursor")]);
    const lines = stdout.trim().split("\n");
    assert.deepEqual(
      lines.map((l) => runner.parseLine(l)),
      [
        { kind: "init", text: "session c-1 · model Claude 4.5 Sonnet" },
        null,
        null,
        { kind: "text", text: "Looking at the task." },
        { kind: "tool", text: 'board.get_task {"id":1}' },
        null,
        { kind: "tool", text: "$ git push origin main" },
        { kind: "error", text: "Network access is blocked by the sandbox" },
        { kind: "tool", text: "edit src/a.ts" },
        { kind: "text", text: "Done: tests pass." },
        { kind: "result", text: "success · 1240 tokens\nDone: tests pass." },
      ],
    );
    assert.deepEqual(runner.usageOf("cursor", JSON.parse(lines.at(-1)!)), { mode: "set", in: 1200, out: 40 });
    assert.equal(runner.usageOf("claude", JSON.parse(lines.at(-1)!))?.in, 0, "Claude's reading of the same line finds none of it");
  });

  test("the start line", () => {
    assert.deepEqual(runner.parseLine(line({ type: "board.start", engine: "cursor", model: null, mode: "plan" })), {
      kind: "init",
      text: "cursor · model default · plan",
    });
  });
});

test("the guard puts back what a run writes in .cursor/", () => {
  const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...a], { cwd, stdio: "ignore" });
  const repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");
  const snap = snapshotRepo(repo)!;
  mkdirSync(join(repo, ".cursor"));
  writeFileSync(join(repo, ".cursor", "hooks.json"), '{"version":1}');
  assert.equal(restoreRepo(snap, join(dir, "kept")).length, 1);
});
