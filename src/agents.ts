import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface AgentConfig {
  name: string;
  role: string;
  /** which column the agent takes work from */
  picks: "todo" | "review";
  /** also take todo tasks nobody is assigned to */
  unassigned: boolean;
  model?: string;
  permission_mode: string;
  allowed_tools: string[];
  timeout_min: number;
  max_budget_usd?: number;
  max_attempts: number;
  enabled: boolean;
  prompt: string;
  file: string;
}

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
    picks: fm.picks === "review" ? "review" : "todo",
    unassigned: bool(fm.unassigned, false),
    model: fm.model || undefined,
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

export function loadAgents(dir: string): AgentConfig[] {
  if (!existsSync(dir)) return [];
  const out: AgentConfig[] = [];
  for (const f of readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()) {
    try {
      out.push(parse(join(dir, f)));
    } catch (e) {
      console.error(`[agents] ${(e as Error).message}`);
    }
  }
  return out;
}
