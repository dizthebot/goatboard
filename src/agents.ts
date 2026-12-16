import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Where the runner reads agent definitions from; the UI's agent editor writes here too. */
export const AGENTS_DIR = process.env.BOARD_AGENTS_DIR ?? join(resolve(import.meta.dirname, ".."), "agents");

export interface AgentConfig {
  name: string;
  role: string;
  /** one line on what the agent is good at; the planner reads it to pick an assignee */
  description: string;
  /** which column the agent takes work from */
  picks: "todo" | "review";
  /** also take todo tasks nobody is assigned to */
  unassigned: boolean;
  /** may ask the board to merge a task's pull request (board.merge_task); the board does the merging */
  can_merge: boolean;
  /** "findings": takes only security findings on its own, and other agents leave those to it (see runner.findingsScope) */
  scope: Scope;
  /** may hand the board a scanner's report about the task it is working on (board.import_findings) */
  can_import_findings: boolean;
  /** which coding agent CLI runs it */
  engine: Engine;
  model?: string;
  /** Codex only: how far its shell commands may reach. Defaults from permission_mode (see sandboxFor). */
  sandbox?: Sandbox;
  permission_mode: string;
  allowed_tools: string[];
  timeout_min: number;
  max_budget_usd?: number;
  max_attempts: number;
  enabled: boolean;
  prompt: string;
  file: string;
}

/** Permission modes the editor may set. bypassPermissions is left out on purpose: agents run unattended. */
export const PERMISSION_MODES = ["default", "acceptEdits", "plan"] as const;
/**
 * What an allowed tool may look like: a tool name, optionally with a rule in parentheses, such as
 * `Read`, `mcp__board` or `Bash(npm test*)`. Anything else, above all a value starting with `-`,
 * could reach `claude` as a command-line flag.
 */
export const TOOL_PATTERN = /^[A-Za-z_][\w-]*(\([^\r\n,]+\))?$/;

/**
 * The CLIs an agent can run on: Claude Code (`claude -p`), OpenAI Codex (`codex exec`), Gemini CLI (`gemini -p`),
 * OpenCode (`opencode run`), GitHub Copilot CLI (`copilot -p`) or Cursor CLI (`cursor-agent -p`).
 */
export const ENGINES = ["claude", "codex", "gemini", "opencode", "copilot", "cursor"] as const;
export type Engine = (typeof ENGINES)[number];
/** What an agent takes on its own: any task, or only tasks made from security findings. */
export const SCOPES = ["all", "findings"] as const;
export type Scope = (typeof SCOPES)[number];
/** Codex sandbox modes. danger-full-access is left out on purpose, like bypassPermissions. */
export const SANDBOXES = ["read-only", "workspace-write"] as const;
export type Sandbox = (typeof SANDBOXES)[number];

/** The sandbox a Codex agent runs in: its own setting, or one that matches its permission mode. */
export const sandboxFor = (a: Pick<AgentConfig, "sandbox" | "permission_mode">): Sandbox =>
  a.sandbox ?? (a.permission_mode === "acceptEdits" ? "workspace-write" : "read-only");
/** Names that already mean something on the board. */
const RESERVED = new Set(["human", "system", "anonymous", "me", "you"]);

/** Tiny frontmatter parser: `key: value` lines, lists as comma-separated values. */
function parse(file: string): AgentConfig {
  const raw = readFileSync(file, "utf8");
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) throw new Error(`${file}: missing frontmatter`);
  const fm: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (kv) fm[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, "");
  }
  if (!fm.name) throw new Error(`${file}: name is required`);
  const bool = (v: string | undefined, d: boolean) => (v == null ? d : v === "true");
  const num = (v: string | undefined, d?: number) => (v == null || v === "" ? d : Number(v));
  return {
    name: fm.name,
    role: fm.role || fm.name,
    description: fm.description || "",
    picks: fm.picks === "review" ? "review" : "todo",
    unassigned: bool(fm.unassigned, false),
    can_merge: bool(fm.can_merge, false),
    scope: fm.scope === "findings" ? "findings" : "all",
    can_import_findings: bool(fm.can_import_findings, false),
    // raw values: validateAgent rejects anything that is not a known engine or sandbox
    engine: (fm.engine || "claude") as Engine,
    model: fm.model || undefined,
    sandbox: (fm.sandbox || undefined) as Sandbox | undefined,
    permission_mode: fm.permission_mode || "acceptEdits",
    allowed_tools: (fm.allowed_tools || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    timeout_min: num(fm.timeout_min, 30)!,
    max_budget_usd: num(fm.max_budget_usd),
    max_attempts: num(fm.max_attempts, 3)!,
    enabled: bool(fm.enabled, true),
    prompt: m[2].trim(),
    file,
  };
}

/**
 * Reads every agent file. Files edited by hand get the same checks as the agent editor: one that
 * fails them is skipped with an error in the log, so it never reaches the runner.
 */
export function loadAgents(dir: string): AgentConfig[] {
  if (!existsSync(dir)) return [];
  const out: AgentConfig[] = [];
  for (const f of readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()) {
    const file = join(dir, f);
    try {
      const parsed = parse(file);
      let checked: AgentInput;
      try {
        checked = validateAgent(parsed);
      } catch (e) {
        throw new Error(`${file}: ${(e as Error).message}`);
      }
      out.push({ ...checked, file });
    } catch (e) {
      console.error(`[agents] skipped: ${(e as Error).message}`);
    }
  }
  // a name is an identity (claims, keys, mentions): two files with one name would make it ambiguous, so neither counts
  const files = new Map<string, string[]>();
  for (const a of out) files.set(a.name, [...(files.get(a.name) ?? []), a.file]);
  return out.filter((a) => {
    const same = files.get(a.name) ?? [];
    if (same.length > 1 && same[0] === a.file) console.error(`[agents] skipped ${same.join(" and ")}: they share the name "${a.name}"`);
    return same.length === 1;
  });
}

export type AgentInput = Omit<AgentConfig, "file">;

/**
 * Checks and normalises an agent coming from the API. Everything ends up in a
 * frontmatter line, so no value may contain a newline, and list items no comma.
 */
export function validateAgent(input: Partial<AgentInput>): AgentInput {
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const oneLine = (field: string, v: string, max: number) => {
    if (/[\r\n]/.test(v)) throw new Error(`${field} must be a single line`);
    if (v.length > max) throw new Error(`${field} is longer than ${max} characters`);
    return v;
  };
  const int = (field: string, v: unknown, min: number, max: number, d: number) => {
    const n = v == null || v === "" ? d : Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${field} must be a whole number from ${min} to ${max}`);
    return n;
  };

  const name = str(input.name).toLowerCase();
  if (!/^[a-z][a-z0-9-]{1,31}$/.test(name)) throw new Error("name: 2–32 characters, lowercase letters, digits and dashes, starting with a letter");
  if (RESERVED.has(name)) throw new Error(`name "${name}" is reserved`);
  const role = str(input.role).toLowerCase() || name;
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(role)) throw new Error("role: lowercase letters, digits and dashes");

  const engine = str(input.engine) || "claude";
  if (!(ENGINES as readonly string[]).includes(engine)) throw new Error(`engine must be one of ${ENGINES.join(", ")}`);
  const sandbox = str(input.sandbox);
  if (sandbox && !(SANDBOXES as readonly string[]).includes(sandbox)) throw new Error(`sandbox must be one of ${SANDBOXES.join(", ")}`);

  const model = str(input.model);
  // OpenCode names a model as provider/model, and some ids have a tag after a colon (ollama/qwen2.5-coder:7b)
  if (model && !/^[a-z0-9][a-z0-9._\-[\]/:@]{1,127}$/i.test(model)) throw new Error("model: an alias such as sonnet, or a model id");
  if (model && engine === "opencode" && !/^[^/]+\/./.test(model))
    throw new Error("model: on OpenCode, provider/model, such as anthropic/claude-sonnet-4-5");
  const permission_mode = str(input.permission_mode) || "acceptEdits";
  if (!(PERMISSION_MODES as readonly string[]).includes(permission_mode))
    throw new Error(`permission_mode must be one of ${PERMISSION_MODES.join(", ")}`);

  const tools = (Array.isArray(input.allowed_tools) ? input.allowed_tools : []).map((t) => str(t)).filter(Boolean);
  for (const t of tools) {
    if (/[,\r\n]/.test(t) || t.length > 120) throw new Error(`allowed tool "${t}" may not contain commas or newlines`);
    if (!TOOL_PATTERN.test(t)) throw new Error(`allowed tool "${t}" must be a tool name such as Read or Bash(npm test*)`);
  }

  let max_budget_usd: number | undefined;
  if (input.max_budget_usd != null && String(input.max_budget_usd) !== "") {
    max_budget_usd = Number(input.max_budget_usd);
    if (!Number.isFinite(max_budget_usd) || max_budget_usd <= 0 || max_budget_usd > 100)
      throw new Error("max_budget_usd must be more than 0 and at most 100");
  }

  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (prompt.length > 20_000) throw new Error("prompt is longer than 20000 characters");

  return {
    name,
    role,
    description: oneLine("description", str(input.description), 200),
    picks: input.picks === "review" ? "review" : "todo",
    unassigned: !!input.unassigned,
    can_merge: input.can_merge === true,
    scope: input.scope === "findings" ? "findings" : "all",
    can_import_findings: input.can_import_findings === true,
    engine: engine as Engine,
    model: model || undefined,
    sandbox: engine === "codex" && sandbox ? (sandbox as Sandbox) : undefined,
    permission_mode,
    allowed_tools: [...new Set(tools)],
    timeout_min: int("timeout_min", input.timeout_min, 1, 240, 30),
    // codex and gemini report no cost, so a spend limit per run would only mislead; the board enforces opencode's
    max_budget_usd: engine === "claude" || engine === "opencode" ? max_budget_usd : undefined,
    max_attempts: int("max_attempts", input.max_attempts, 1, 10, 3),
    enabled: input.enabled !== false,
    prompt,
  };
}

/** The markdown file for an agent: frontmatter, then the role prompt. */
export function serializeAgent(a: AgentInput): string {
  const lines = [
    `name: ${a.name}`,
    `role: ${a.role}`,
    a.description && `description: ${a.description}`,
    `picks: ${a.picks}`,
    `unassigned: ${a.unassigned}`,
    a.can_merge && "can_merge: true",
    a.scope === "findings" && "scope: findings",
    a.can_import_findings && "can_import_findings: true",
    a.engine !== "claude" && `engine: ${a.engine}`,
    a.model && `model: ${a.model}`,
    a.sandbox && `sandbox: ${a.sandbox}`,
    `permission_mode: ${a.permission_mode}`,
    a.allowed_tools.length > 0 && `allowed_tools: ${a.allowed_tools.join(", ")}`,
    `timeout_min: ${a.timeout_min}`,
    a.max_budget_usd != null && `max_budget_usd: ${a.max_budget_usd}`,
    `max_attempts: ${a.max_attempts}`,
    !a.enabled && "enabled: false",
  ].filter(Boolean);
  return `---\n${lines.join("\n")}\n---\n${a.prompt}\n`;
}

/**
 * Creates or updates an agent file. `previous` is the name being edited, so a
 * rename moves the file; without it the name must be new.
 */
export function saveAgent(dir: string, input: Partial<AgentInput>, previous?: string): AgentConfig {
  const a = validateAgent(input);
  const all = loadAgents(dir);
  const clash = all.find((x) => x.name === a.name);
  const current = previous ? all.find((x) => x.name === previous) : undefined;
  if (previous && !current) throw new Error(`agent "${previous}" not found`);
  if (clash && clash !== current) throw new Error(`an agent called "${a.name}" already exists`);

  const file = join(dir, `${a.name}.md`);
  if (current && current.file !== file) {
    if (existsSync(file)) throw new Error(`${a.name}.md already exists`);
    renameSync(current.file, file);
  } else if (!current && existsSync(file)) {
    throw new Error(`${a.name}.md already exists`);
  }
  writeFileSync(file, serializeAgent(a));
  return { ...a, file };
}

export function deleteAgent(dir: string, name: string) {
  const a = loadAgents(dir).find((x) => x.name === name);
  if (!a) throw new Error(`agent "${name}" not found`);
  unlinkSync(a.file);
}

export interface AgentState {
  name: string;
  status: string;
  current_task: number | null;
  last_seen: number | null;
}

/** What list_agents returns: each configured agent's purpose, plus what it is doing (only the live fields). */
export function agentSummaries(agents: AgentConfig[], state: AgentState[]) {
  const live = new Map(state.map((a) => [a.name, a]));
  return agents.map((a) => ({
    name: a.name,
    role: a.role,
    description: a.description,
    picks: a.picks,
    takes_unassigned: a.unassigned,
    can_merge: a.can_merge,
    only_security_findings: a.scope === "findings",
    can_import_findings: a.can_import_findings,
    enabled: a.enabled,
    status: live.get(a.name)?.status ?? "idle",
    current_task: live.get(a.name)?.current_task ?? null,
    last_seen: live.get(a.name)?.last_seen ?? null,
  }));
}
