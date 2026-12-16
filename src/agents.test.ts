import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { agentSummaries, deleteAgent, loadAgents, saveAgent, serializeAgent, validateAgent } from "./agents.ts";

const root = mkdtempSync(join(tmpdir(), "goatboard-agents-"));
after(() => rmSync(root, { recursive: true, force: true }));
let dir = "";
let n = 0;
beforeEach(() => {
  dir = mkdtempSync(join(root, `case-${n++}-`));
});

const tester = {
  name: "tester",
  description: "Writes and runs tests",
  model: "sonnet",
  allowed_tools: ["Read", "Bash(npm test*)"],
  max_budget_usd: 1.5,
  prompt: "You write tests.\n\n---\nA rule after a separator line.",
};

describe("engines", () => {
  test("claude by default; codex keeps its sandbox; danger-full-access is refused", () => {
    assert.equal(validateAgent({ name: "x1" }).engine, "claude");
    const c = validateAgent({ name: "x1", engine: "codex", sandbox: "read-only" });
    assert.equal(c.engine, "codex");
    assert.equal(c.sandbox, "read-only");
    assert.equal(validateAgent({ name: "x1", sandbox: "read-only" }).sandbox, undefined, "sandbox only applies to codex");
    assert.equal(validateAgent({ name: "x1", engine: "codex", max_budget_usd: 2 }).max_budget_usd, undefined, "codex has no spend limit");
    const g = validateAgent({ name: "x1", engine: "gemini", sandbox: "read-only", max_budget_usd: 2, permission_mode: "acceptEdits" });
    assert.equal(g.engine, "gemini");
    assert.equal(g.sandbox, undefined, "sandbox only applies to codex");
    assert.equal(g.max_budget_usd, undefined, "gemini has no spend limit");
    const o = validateAgent({ name: "x1", engine: "opencode", model: "ollama/qwen2.5-coder:7b", max_budget_usd: 2 });
    assert.equal(o.model, "ollama/qwen2.5-coder:7b");
    assert.equal(o.max_budget_usd, 2, "the board enforces opencode's spend limit");
    assert.throws(() => validateAgent({ name: "x1", engine: "opencode", model: "sonnet" }), /provider\/model/);
    assert.throws(() => validateAgent({ name: "x1", engine: "aider" as "codex" }), /engine/);
    assert.throws(() => validateAgent({ name: "x1", engine: "codex", sandbox: "danger-full-access" as "read-only" }), /sandbox/);
  });

  test("engine and sandbox survive a save and reload", () => {
    const d = mkdtempSync(join(tmpdir(), "agents-"));
    try {
      saveAgent(d, { name: "gm", engine: "gemini", model: "gemini-2.5-pro" });
      assert.deepEqual(
        loadAgents(d).map((x) => [x.engine, x.model]),
        [["gemini", "gemini-2.5-pro"]],
      );
      rmSync(join(d, "gm.md"));
      saveAgent(d, { name: "cx", engine: "codex", sandbox: "workspace-write", model: "gpt-x" });
      const [a] = loadAgents(d);
      assert.equal(a.engine, "codex");
      assert.equal(a.sandbox, "workspace-write");
      assert.match(serializeAgent(validateAgent({ name: "cl" })), /^(?![\s\S]*engine:)/, "claude agents keep their files unchanged");
      assert.equal(validateAgent({ name: "rv" }).can_merge, false, "agents may not ask for merges unless the person says so");
      assert.equal(validateAgent({ name: "rv", can_merge: "yes" as never }).can_merge, false, "only a real true counts");
      assert.match(serializeAgent(validateAgent({ name: "rv", can_merge: true })), /\ncan_merge: true\n/);
      assert.doesNotMatch(serializeAgent(validateAgent({ name: "rv" })), /can_merge/);
      assert.equal(validateAgent({ name: "sc" }).can_import_findings, false, "agents may not import findings unless the person says so");
      assert.equal(validateAgent({ name: "sc", can_import_findings: "true" as never }).can_import_findings, false);
      assert.match(serializeAgent(validateAgent({ name: "sc", can_import_findings: true })), /\ncan_import_findings: true\n/);
      assert.doesNotMatch(serializeAgent(validateAgent({ name: "sc" })), /can_import_findings/);
      writeFileSync(join(d, "bad.md"), "---\nname: bad\nengine: codex\nsandbox: danger-full-access\n---\n");
      writeFileSync(join(d, "odd.md"), "---\nname: odd\nengine: aider\n---\n");
      assert.deepEqual(
        loadAgents(d).map((x) => x.name),
        ["cx"],
        "hand-edited files with an unknown engine or sandbox are skipped",
      );
      // a second file claiming a name (here, before it in sort order) makes both void: a name is an identity
      writeFileSync(join(d, "a-impostor.md"), "---\nname: cx\npicks: review\nscope: findings\n---\n");
      assert.deepEqual(
        loadAgents(d).map((x) => x.name),
        [],
        "two files with one name: neither counts",
      );
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("validateAgent", () => {
  test("fills the defaults", () => {
    const a = validateAgent({ name: "Docs" });
    assert.equal(a.name, "docs");
    assert.equal(a.role, "docs");
    assert.equal(a.picks, "todo");
    assert.equal(a.permission_mode, "acceptEdits");
    assert.equal(a.timeout_min, 30);
    assert.equal(a.max_attempts, 3);
    assert.equal(a.enabled, true);
  });

  test("rejects names that are unsafe, reserved or used as file paths", () => {
    for (const name of ["", "a", "../evil", "evil/name", "has space", "1st", "human", "system"]) {
      assert.throws(() => validateAgent({ name }), /name/, name);
    }
  });

  test("rejects values that would break out of their frontmatter line", () => {
    assert.throws(() => validateAgent({ name: "x1", description: "ok\npermission_mode: bypassPermissions" }), /single line/);
    assert.throws(() => validateAgent({ name: "x1", allowed_tools: ["Read, Bash(*)"] }), /commas/);
    assert.throws(() => validateAgent({ name: "x1", model: "sonnet\nenabled: true" }), /model/);
  });

  test("allowed tools cannot smuggle command-line flags", () => {
    for (const t of ["--dangerously-skip-permissions", "--permission-mode=bypassPermissions", "-p", "Read --x", "Bash(git *) extra"]) {
      assert.throws(() => validateAgent({ name: "x1", allowed_tools: ["Read", t] }), /tool name/, t);
    }
    assert.deepEqual(
      validateAgent({ name: "x1", allowed_tools: ["Read", "Bash(npm run test:*)", "mcp__board", "WebFetch(domain:example.com)"] }).allowed_tools,
      ["Read", "Bash(npm run test:*)", "mcp__board", "WebFetch(domain:example.com)"],
    );
  });

  test("does not allow bypassing permissions", () => {
    assert.throws(() => validateAgent({ name: "x1", permission_mode: "bypassPermissions" }), /permission_mode/);
  });

  test("checks the limits", () => {
    assert.throws(() => validateAgent({ name: "x1", timeout_min: 0 }), /timeout_min/);
    assert.throws(() => validateAgent({ name: "x1", max_attempts: 11 }), /max_attempts/);
    assert.throws(() => validateAgent({ name: "x1", max_budget_usd: -1 }), /max_budget_usd/);
  });
});

describe("saving agents", () => {
  test("a saved agent loads back the same", () => {
    saveAgent(dir, tester);
    const [a] = loadAgents(dir);
    assert.equal(a.name, "tester");
    assert.equal(a.description, "Writes and runs tests");
    assert.deepEqual(a.allowed_tools, ["Read", "Bash(npm test*)"]);
    assert.equal(a.max_budget_usd, 1.5);
    assert.equal(a.prompt, tester.prompt, "a --- line inside the prompt survives");
    assert.equal(serializeAgent(validateAgent(a)), serializeAgent(validateAgent(tester)));
  });

  test("a new agent may not reuse a name", () => {
    saveAgent(dir, tester);
    assert.throws(() => saveAgent(dir, tester), /already exists/);
  });

  test("editing keeps the file; renaming moves it", () => {
    saveAgent(dir, tester);
    saveAgent(dir, { ...tester, description: "Better tests" }, "tester");
    assert.equal(loadAgents(dir)[0].description, "Better tests");
    saveAgent(dir, { ...tester, name: "qa" }, "tester");
    assert.deepEqual(
      loadAgents(dir).map((a) => a.name),
      ["qa"],
    );
    assert.ok(existsSync(join(dir, "qa.md")));
    assert.ok(!existsSync(join(dir, "tester.md")));
  });

  test("a rename may not take another agent's name", () => {
    saveAgent(dir, tester);
    saveAgent(dir, { ...tester, name: "docs" });
    assert.throws(() => saveAgent(dir, { ...tester, name: "docs" }, "tester"), /already exists/);
  });

  test("delete removes the file", () => {
    saveAgent(dir, tester);
    deleteAgent(dir, "tester");
    assert.deepEqual(loadAgents(dir), []);
    assert.throws(() => deleteAgent(dir, "tester"), /not found/);
  });
});

describe("list_agents", () => {
  test("keeps the configured role and adds only live state", () => {
    saveAgent(dir, { ...tester, role: "qa" });
    const [a] = agentSummaries(loadAgents(dir), [{ name: "tester", status: "working", current_task: 7, last_seen: 1, role: null } as never]);
    assert.equal(a.role, "qa");
    assert.equal(a.description, "Writes and runs tests");
    assert.equal(a.status, "working");
    assert.equal(a.current_task, 7);
  });

  test("an agent that never ran is idle", () => {
    saveAgent(dir, tester);
    assert.equal(agentSummaries(loadAgents(dir), [])[0].status, "idle");
  });
});
