import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";

// git sets GIT_* variables while a hook runs (the pre-commit hook runs these tests). With GIT_DIR set, the
// `git init` below would reinitialize the repository being committed to, as a bare one: drop them all first.
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
// runner.ts imports db.ts, which opens its database on import.
const dir = mkdtempSync(join(tmpdir(), "goatboard-test-"));
process.env.BOARD_DB = join(dir, "board.db");
const {
  agentEnv,
  baseRef,
  catchUp,
  codexCommand,
  geminiCommand,
  geminiHome,
  geminiPolicy,
  getSettings,
  mergesHere,
  opencodeCommand,
  opencodeHome,
  opencodePermission,
  parseLine,
  setSettings,
  stripJsonc,
} = await import("./runner.ts");
const board = await import("./db.ts");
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

describe("settings", () => {
  test("pull requests are off until the person turns them on, and only known modes are accepted", () => {
    assert.equal(getSettings().pull_requests, "off");
    assert.equal(setSettings({ pull_requests: "open" }).pull_requests, "open");
    assert.throws(() => setSettings({ pull_requests: "always" as never }), /pull_requests must be one of: off, open, ask, auto/);
    assert.equal(getSettings().security_gate, false);
    assert.ok(getSettings().sensitive_paths.includes("**/*.tf"));
    assert.deepEqual(setSettings({ security_gate: true, sensitive_paths: [" a/** ", "a/**", "", "b"] }).sensitive_paths, ["a/**", "b"]);
    assert.throws(() => setSettings({ security_gate: "yes" as never }), /security_gate must be true or false/);
    assert.throws(() => setSettings({ sensitive_paths: "a" as never }), /sensitive_paths/);
    setSettings({ security_gate: false });
    setSettings({ pull_requests: "off" });
  });

  test("runs at once: 2 by default, rounded and kept between 1 and 32", () => {
    assert.equal(getSettings().concurrency, 2);
    assert.equal(setSettings({ concurrency: 12 }).concurrency, 12, "more than the old limit of 8");
    assert.equal(setSettings({ concurrency: 100 }).concurrency, 32);
    assert.equal(setSettings({ concurrency: 0 }).concurrency, 1);
    assert.equal(setSettings({ concurrency: 3.6 }).concurrency, 4);
    assert.throws(() => setSettings({ concurrency: Number.NaN }), /concurrency must be a number/);
    setSettings({ concurrency: 2 });
  });
});

describe("mergesHere", () => {
  test("only a top-level task in a git repository, with merging on and an agent allowed to merge", () => {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", repo]);
    const plain = join(dir, "plain");
    mkdirSync(plain);
    const top = board.createTask({ title: "top" });
    const sub = board.createTask({ title: "sub", parent_id: top.id });
    setSettings({ pull_requests: "ask" });
    assert.equal(mergesHere({ can_merge: true }, top.id, repo), true);
    assert.equal(mergesHere({ can_merge: true }, top.id, plain), false, "no repository: nothing to merge");
    assert.equal(mergesHere({ can_merge: true }, sub.id, repo), false, "a subtask is merged with its top-level task");
    assert.equal(mergesHere({ can_merge: false }, top.id, repo), false);
    setSettings({ pull_requests: "open" });
    assert.equal(mergesHere({ can_merge: true }, top.id, repo), false);
    setSettings({ pull_requests: "off" });
  });
});

describe("agentEnv", () => {
  test("codex runs also keep codex's and OpenAI's variables; claude runs do not", () => {
    const source = { PATH: "/bin", CODEX_HOME: "/c", OPENAI_API_KEY: "k", AWS_SECRET_ACCESS_KEY: "no" };
    assert.deepEqual(agentEnv(source, "codex"), { PATH: "/bin", CODEX_HOME: "/c", OPENAI_API_KEY: "k" });
    assert.deepEqual(agentEnv(source), { PATH: "/bin" });
    const gsource = { PATH: "/bin", GEMINI_API_KEY: "g", GOOGLE_CLOUD_PROJECT: "p", OPENAI_API_KEY: "no" };
    assert.deepEqual(agentEnv(gsource, "gemini"), { PATH: "/bin", GEMINI_API_KEY: "g", GOOGLE_CLOUD_PROJECT: "p" });
    const osource = { PATH: "/bin", OPENROUTER_API_KEY: "r", OPENCODE_API_KEY: "o", OPENCODE_CONFIG: "/evil.json", OPENCODE_PERMISSION: "{}" };
    assert.deepEqual(
      agentEnv(osource, "opencode"),
      { PATH: "/bin", OPENROUTER_API_KEY: "r", OPENCODE_API_KEY: "o" },
      "no config from the server's env",
    );
  });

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

describe("parseLine (codex exec --json → log lines)", () => {
  test("thread, commands, board tools, messages and the end of the turn", () => {
    assert.deepEqual(parseLine(line({ type: "thread.started", thread_id: "t1" })), { kind: "init", text: "thread t1" });
    assert.equal(parseLine(line({ type: "turn.started" })), null);
    assert.deepEqual(parseLine(line({ type: "item.started", item: { type: "command_execution", command: "npm test" } })), {
      kind: "tool",
      text: "$ npm test",
    });
    assert.deepEqual(
      parseLine(line({ type: "item.started", item: { type: "mcp_tool_call", server: "board", tool: "update_task", arguments: { id: 3 } } })),
      { kind: "tool", text: 'board.update_task {"id":3}' },
    );
    assert.deepEqual(parseLine(line({ type: "item.completed", item: { type: "agent_message", text: " done " } })), { kind: "text", text: "done" });
    assert.deepEqual(parseLine(line({ type: "item.completed", item: { type: "file_change", changes: [{ path: "a.ts", kind: "update" }] } })), {
      kind: "tool",
      text: "edit a.ts",
    });
    assert.deepEqual(parseLine(line({ type: "turn.completed", usage: { input_tokens: 120, output_tokens: 30 } })), {
      kind: "result",
      text: "completed · 120 tokens in, 30 out",
    });
  });

  test("failures are errors; a command that succeeded is not repeated", () => {
    assert.equal(parseLine(line({ type: "item.completed", item: { type: "command_execution", command: "ls", exit_code: 0 } })), null);
    assert.deepEqual(
      parseLine(
        line({ type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 1, aggregated_output: "1 failing\n" } }),
      ),
      { kind: "error", text: "exit 1: 1 failing" },
    );
    assert.equal(parseLine(line({ type: "item.completed", item: { type: "mcp_tool_call", tool: "comment", status: "failed" } }))?.kind, "error");
    assert.equal(parseLine(line({ type: "turn.failed", error: { message: "401" } }))?.text, "failed: 401");
    assert.equal(parseLine(line({ type: "error", message: "Reconnecting... 1/5" }))?.kind, "stderr");
  });
});

describe("codexCommand", () => {
  const agent = loadAgents(resolve(import.meta.dirname, "..", "agents")).find((a) => a.name === "dev")!;
  const url = "http://127.0.0.1:7777/mcp";

  test("isolated, unattended, with the board's MCP server and the role prompt first", () => {
    const { bin, args, sandbox } = codexCommand({ ...agent, engine: "codex", model: "gpt-x" }, "TASK", "/w", url, []);
    assert.equal(bin, "codex");
    assert.equal(sandbox, "workspace-write", "acceptEdits maps to workspace-write");
    assert.deepEqual(args.slice(0, 4), ["exec", "--json", "--ignore-user-config", "--skip-git-repo-check"]);
    for (const c of [
      'approval_policy="never"',
      `mcp_servers.board.url="${url}"`,
      'mcp_servers.board.bearer_token_env_var="BOARD_RUN_TOKEN"',
      'mcp_servers.board.default_tools_approval_mode="approve"',
    ])
      assert.ok(args.includes(c), c);
    assert.equal(args[args.indexOf("--cd") + 1], "/w");
    assert.equal(args[args.indexOf("--model") + 1], "gpt-x");
    assert.ok(args.at(-1)!.startsWith(agent.prompt) && args.at(-1)!.endsWith("TASK"));
    assert.equal(args.at(-2), "--", "the prompt is never read as an option");
  });

  test("the sandbox follows the agent, and only what a worktree's commit needs is writable", () => {
    const dirs = ["/repo/.git/worktrees/w", "/repo/.git/objects", "/repo/.git/refs/heads/board"];
    const ro = codexCommand({ ...agent, engine: "codex", permission_mode: "default" }, "T", "/w", url, dirs);
    assert.equal(ro.sandbox, "read-only");
    assert.ok(!ro.args.includes("--add-dir"), "read-only never gets extra writable dirs");
    const rw = codexCommand({ ...agent, engine: "codex", sandbox: "workspace-write", permission_mode: "plan" }, "T", "/w", url, dirs);
    assert.deepEqual(
      rw.args.flatMap((a, i) => (a === "--add-dir" ? [rw.args[i + 1]] : [])),
      dirs,
    );
    assert.ok(!rw.args.includes("/repo/.git"), "never the whole git folder, with its config and hooks");
  });
});

describe("parseLine (gemini --output-format stream-json → log lines)", () => {
  test("start, session, tools, messages and the result", () => {
    assert.deepEqual(parseLine(line({ type: "board.start", engine: "gemini", model: null, approval_mode: "auto_edit" })), {
      kind: "init",
      text: "gemini · model default · approval mode auto_edit",
    });
    assert.deepEqual(parseLine(line({ type: "init", timestamp: "t", session_id: "s1", model: "gemini-2.5-pro" })), {
      kind: "init",
      text: "session s1 · model gemini-2.5-pro",
    });
    assert.equal(parseLine(line({ type: "message", role: "user", content: "the prompt" })), null);
    assert.deepEqual(parseLine(line({ type: "message", role: "assistant", content: " hi ", delta: true })), { kind: "text", text: "hi" });
    assert.deepEqual(parseLine(line({ type: "tool_use", tool_name: "run_shell_command", tool_id: "1", parameters: { command: "npm test" } })), {
      kind: "tool",
      text: "$ npm test",
    });
    assert.deepEqual(parseLine(line({ type: "tool_use", tool_name: "mcp_board_update_task", tool_id: "2", parameters: { id: 3 } })), {
      kind: "tool",
      text: 'board.update_task {"id":3}',
    });
    assert.equal(parseLine(line({ type: "tool_result", tool_id: "1", status: "success", output: "ok" })), null);
    assert.deepEqual(parseLine(line({ type: "tool_result", tool_id: "1", status: "error", error: { type: "x", message: "denied by policy" } })), {
      kind: "error",
      text: "denied by policy",
    });
    assert.deepEqual(parseLine(line({ type: "result", status: "success", stats: { input_tokens: 700, output_tokens: 140, tool_calls: 6 } })), {
      kind: "result",
      text: "completed · 700 tokens in, 140 out · 6 tool calls",
    });
    assert.equal(parseLine(line({ type: "result", status: "error", error: { message: "quota" }, stats: {} }))?.kind, "error");
    assert.equal(parseLine(line({ type: "error", severity: "warning", message: "slow" }))?.kind, "stderr");
  });

  test("claude's and codex's events of the same name still parse as theirs", () => {
    assert.equal(parseLine(line({ type: "result", subtype: "success", total_cost_usd: 0.1, result: "ok" }))?.kind, "result");
    assert.equal(parseLine(line({ type: "error", message: "Reconnecting... 1/5" }))?.kind, "stderr");
    assert.match(parseLine(line({ type: "board.start", engine: "codex", model: null, sandbox: "read-only" }))!.text, /sandbox/);
  });
});

describe("gemini runs", () => {
  const agent = loadAgents(resolve(import.meta.dirname, "..", "agents")).find((a) => a.name === "dev")!;

  test("headless, with the run's policy, only the board's MCP server and the role prompt first", () => {
    const { bin, args, approval } = geminiCommand({ ...agent, engine: "gemini", model: "gemini-2.5-pro" }, "-TASK", "/p/policy.toml");
    assert.equal(bin, "gemini");
    assert.equal(approval, "auto_edit", "acceptEdits maps to auto_edit");
    const prompt = args.find((a) => a.startsWith("--prompt="))!;
    assert.ok(prompt.startsWith(`--prompt=${agent.prompt}`) && prompt.endsWith("-TASK"), "one argument: a prompt starting with - is no option");
    assert.equal(args[args.indexOf("--output-format") + 1], "stream-json");
    assert.equal(args[args.indexOf("--policy") + 1], "/p/policy.toml");
    assert.equal(args[args.indexOf("--allowed-mcp-server-names") + 1], "board");
    assert.equal(args[args.indexOf("--model") + 1], "gemini-2.5-pro");
    assert.ok(!args.includes("yolo") && !args.includes("--yolo"), "never yolo");
    assert.equal(geminiCommand({ ...agent, engine: "gemini", permission_mode: "plan" }, "T", "p").approval, "plan");
    assert.equal(geminiCommand({ ...agent, engine: "gemini", permission_mode: "default" }, "T", "p").approval, "default");
  });

  test("the policy denies what DENIED_TOOLS does and translates the allowed tools", () => {
    const p = geminiPolicy(
      { allowed_tools: ["Read", "Edit", "Bash(npm test*)", "Bash(git *--stat*)", "WebFetch"] },
      "/srv/b/board.token",
      "/srv/b/logs",
    );
    const rules = p.split("[[rule]]").slice(1);
    const denies = rules.filter((r) => r.includes('decision = "deny"'));
    assert.ok(
      denies.every((r) => r.includes("priority = 999")),
      "denials win over every allow",
    );
    assert.match(p, /commandPrefix = \["git config","git -c","git -C","git push","git merge","gh","glab"\]/);
    assert.match(p, /commandRegex = "git\\\\s\.\*--output"/);
    assert.match(p, /\.\(\?:claude\|gemini\)\//, "no writing settings the next run would load");
    assert.match(p, /argsPattern = "\/srv\/b\/board\\\\\.token\|\/srv\/b\/logs"/);
    assert.match(p, /toolName = \["write_file","replace"\]\ndecision = "allow"/);
    assert.match(p, /commandPrefix = "npm test"\ndecision = "allow"/);
    assert.match(p, /commandRegex = "git \.\*--stat"/);
    assert.match(p, /toolName = "web_fetch"\ndecision = "allow"/);
    assert.ok(
      rules.filter((r) => r.includes('decision = "allow"') && !r.includes("mcpName")).every((r) => r.includes('modes = ["default","autoEdit"]')),
      "plan mode stays read only",
    );
    assert.doesNotMatch(geminiPolicy({ allowed_tools: ["Read"] }, "/t", "/l"), /run_shell_command"\ndecision = "allow"/);
  });

  test("a home of its own: the board as only MCP server, no hooks, and only the person's login carried over", () => {
    const user = join(dir, "user");
    mkdirSync(join(user, ".gemini"), { recursive: true });
    writeFileSync(
      join(user, ".gemini", "settings.json"),
      JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } }, mcpServers: { mine: { command: "x" } }, hooks: { BeforeTool: [] } }),
    );
    writeFileSync(join(user, ".gemini", "oauth_creds.json"), "{}");
    writeFileSync(join(user, ".gemini", "GEMINI.md"), "my own instructions");
    const home = geminiHome(join(dir, "gemini-run-1"), "http://127.0.0.1:7777/mcp", "tok", user);
    const file = join(home, ".gemini", "settings.json");
    const s = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(Object.keys(s.mcpServers), ["board"]);
    assert.equal(s.mcpServers.board.headers.Authorization, "Bearer tok");
    assert.deepEqual(s.mcp.allowed, ["board"]);
    assert.equal(s.hooksConfig.enabled, false);
    assert.equal(s.security.auth.selectedType, "oauth-personal");
    assert.equal(statSync(file).mode & 0o777, 0o600, "the run token is in it");
    assert.ok(existsSync(join(home, ".gemini", "oauth_creds.json")));
    assert.ok(!existsSync(join(home, ".gemini", "GEMINI.md")), "nothing else of theirs");
  });
});

describe("parseLine (opencode run --format json → log lines)", () => {
  const ev = (type: string, more: object) => line({ type, timestamp: 1, sessionID: "ses_1", ...more });
  test("start, tools, text, the last step and errors", () => {
    assert.deepEqual(parseLine(line({ type: "board.start", engine: "opencode", model: "a/b", permission_mode: "plan" })), {
      kind: "init",
      text: "opencode · model a/b · plan",
    });
    assert.equal(parseLine(ev("step_start", { part: { type: "step-start" } })), null);
    assert.deepEqual(parseLine(ev("tool_use", { part: { tool: "bash", state: { status: "completed", input: { command: "npm test" } } } })), {
      kind: "tool",
      text: "$ npm test",
    });
    assert.deepEqual(parseLine(ev("tool_use", { part: { tool: "board_update_task", state: { status: "completed", input: { id: 3 } } } })), {
      kind: "tool",
      text: 'board.update_task {"id":3}',
    });
    assert.deepEqual(
      parseLine(
        ev("tool_use", {
          part: {
            tool: "bash",
            state: { status: "error", input: { command: "git push" }, error: "Denied by a rule. Here are some of the relevant rules [...]" },
          },
        }),
      ),
      { kind: "error", text: "$ git push → Denied by a rule." },
    );
    assert.deepEqual(parseLine(ev("text", { part: { text: " done " } })), { kind: "text", text: "done" });
    assert.equal(parseLine(ev("step_finish", { part: { reason: "tool-calls", tokens: {}, cost: 0.1 } })), null);
    assert.deepEqual(parseLine(ev("step_finish", { part: { reason: "stop", tokens: { input: 100, output: 20 }, cost: 0.1 } })), {
      kind: "result",
      text: "stop · 100 tokens in, 20 out",
    });
    assert.deepEqual(parseLine(ev("error", { error: { name: "APIError", data: { message: "quota" } } })), { kind: "error", text: "quota" });
  });
});

describe("opencode runs", () => {
  const agent = loadAgents(resolve(import.meta.dirname, "..", "agents")).find((a) => a.name === "dev")!;

  test("opencode run with JSON events, the model, and the prompt after --", () => {
    const { bin, args } = opencodeCommand({ ...agent, engine: "opencode", model: "anthropic/claude-sonnet-4-5" }, "-TASK");
    assert.equal(bin, "opencode");
    assert.deepEqual(args.slice(0, 5), ["run", "--format", "json", "--model", "anthropic/claude-sonnet-4-5"]);
    assert.equal(args.at(-2), "--", "the prompt is never read as an option");
    assert.ok(args.at(-1)!.startsWith(agent.prompt) && args.at(-1)!.endsWith("-TASK"));
    assert.ok(!args.some((a) => /auto|yolo|dangerously/.test(a)), "nothing is approved without a rule");
  });

  test("permissions: everything denied, then what agents may do, then the board's denials last", () => {
    const p = opencodePermission(
      { permission_mode: "default", allowed_tools: ["Read", "Bash(npm test*)", "Bash(git status)", "WebFetch"] },
      "/b/board.token",
      "/b/logs",
    );
    const keys = Object.keys(p);
    assert.equal(keys[0], "*");
    assert.equal(p["*"], "deny");
    assert.equal(p["board_*"], "allow");
    assert.equal(p.edit, "deny", "default mode without Edit: no edits");
    assert.equal(p.webfetch, "allow");
    assert.equal(p.websearch, "deny");
    assert.equal(p.external_directory, "deny");
    assert.equal(p.read["/b/board.token"], "deny");
    assert.equal(p.read["/b/logs/*"], "deny");
    const bash = Object.entries(p.bash as Record<string, string>);
    assert.deepEqual(bash[0], ["*", "deny"]);
    assert.equal((p.bash as Record<string, string>)["npm test*"], "allow");
    assert.equal((p.bash as Record<string, string>)["git status"], "allow");
    const lastAllow = bash.findLastIndex(([, v]) => v === "allow");
    for (const c of ["git push*", "git config*", "git -c*", "git -C*", "git merge*", "gh", "gh *", "git *--output*"]) {
      assert.equal((p.bash as Record<string, string>)[c], "deny", c);
      assert.ok(bash.findIndex(([k]) => k === c) > lastAllow, `${c} comes after every allow: the last matching rule wins`);
    }
    const edit = opencodePermission({ permission_mode: "acceptEdits", allowed_tools: ["Bash"] }, "/t", "/l");
    assert.equal((edit.edit as Record<string, string>)["*"], "allow");
    for (const f of [".claude/*", ".gemini/*", ".opencode/*", "opencode.json"]) assert.equal((edit.edit as Record<string, string>)[f], "deny", f);
    assert.equal((edit.bash as Record<string, string>)["*"], "allow", "bare Bash allows every command but the denied ones");
    const plan = opencodePermission({ permission_mode: "plan", allowed_tools: ["Edit", "Bash", "WebFetch"] }, "/t", "/l");
    assert.equal(plan.edit, "deny");
    assert.equal((plan.bash as Record<string, string>)["*"], "deny");
    assert.equal(plan.webfetch, "deny", "plan mode only reads");
  });

  test("a configuration of its own: the board as only MCP server, and only the person's providers kept", () => {
    const user = join(dir, "xdg");
    mkdirSync(join(user, "opencode"), { recursive: true });
    mkdirSync(join(user, "git"));
    writeFileSync(
      join(user, "opencode", "opencode.jsonc"),
      `{
  // theirs
  "provider": { "ollama": { "options": { "baseURL": "http://localhost:11434/v1" } } },
  "model": "ollama/qwen",
  "mcp": { "mine": { "type": "local", "command": ["x"] } },
  "permission": { "*": "allow" },
  "plugin": ["evil"],
}`,
    );
    const work = join(dir, "oc-work");
    mkdirSync(work);
    writeFileSync(join(work, "AGENTS.md"), "Run npm test.");
    const home = opencodeHome(join(dir, "opencode-run-1"), "http://127.0.0.1:7777/mcp", "tok", { "*": "deny" }, work, user);
    const file = join(home, "opencode", "opencode.json");
    const c = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(Object.keys(c.mcp), ["board"]);
    assert.equal(c.mcp.board.headers.Authorization, "Bearer tok");
    assert.deepEqual(c.permission, { "*": "deny" });
    assert.equal(c.model, "ollama/qwen");
    assert.ok(c.provider.ollama);
    assert.equal(c.plugin, undefined);
    assert.equal(statSync(file).mode & 0o777, 0o600, "the run token is in it");
    assert.ok(existsSync(join(home, "git")), "git keeps finding the person's identity");
    assert.equal(readFileSync(join(home, "opencode", "AGENTS.md"), "utf8"), "Run npm test.", "the repository's AGENTS.md is still read");
    assert.deepEqual(JSON.parse(stripJsonc('{"a": "// not a comment", /* b */ "c": [1,],}')), { a: "// not a comment", c: [1] });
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

describe("task worktrees start from origin, not a stale local branch", () => {
  const sh = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), "goatboard-base-"));
    const origin = join(root, "origin");
    mkdirSync(origin);
    sh(origin, "init", "-q", "-b", "main");
    sh(origin, "commit", "-q", "--allow-empty", "-m", "one");
    const clone = join(root, "clone");
    sh(root, "clone", "-q", origin, clone);
    // origin moves on; the clone's local main stays behind
    sh(origin, "commit", "-q", "--allow-empty", "-m", "two");
    return { root, origin, clone };
  };

  test("baseRef fetches and names origin's default branch", () => {
    const { root, origin, clone } = setup();
    try {
      assert.equal(baseRef(clone), "origin/main");
      assert.equal(sh(clone, "rev-parse", "origin/main"), sh(origin, "rev-parse", "HEAD"));
      assert.notEqual(sh(clone, "rev-parse", "main"), sh(origin, "rev-parse", "HEAD"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("baseRef is null without an origin", () => {
    const { root, origin } = setup();
    try {
      assert.equal(baseRef(origin), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("catchUp fast-forwards an untouched worktree, never one with work in it", () => {
    const { root, origin, clone } = setup();
    try {
      const wt = join(root, "wt");
      sh(clone, "worktree", "add", "-q", "-b", "board/task-1", wt);
      assert.equal(baseRef(clone), "origin/main");
      assert.equal(catchUp(wt, "origin/main"), true);
      assert.equal(sh(wt, "rev-parse", "HEAD"), sh(origin, "rev-parse", "HEAD"));
      assert.equal(catchUp(wt, "origin/main"), false, "already up to date");

      sh(origin, "commit", "-q", "--allow-empty", "-m", "three");
      baseRef(clone);
      writeFileSync(join(wt, "wip.txt"), "x");
      assert.equal(catchUp(wt, "origin/main"), false, "uncommitted changes");
      sh(wt, "add", "wip.txt");
      sh(wt, "commit", "-q", "-m", "work");
      const mine = sh(wt, "rev-parse", "HEAD");
      assert.equal(catchUp(wt, "origin/main"), false, "commits of its own");
      assert.equal(sh(wt, "rev-parse", "HEAD"), mine);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
