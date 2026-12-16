import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { AGENTS_DIR, loadAgents } from "./agents.ts";
import * as board from "./db.ts";
import { localPath } from "./remote.ts";

/**
 * The security gate: two keys for sensitive changes. When it is on, a top-level task whose branch changes a sensitive
 * file (authentication, cryptography, CI, containers, infrastructure, dependencies, secrets…) needs two approvals from
 * two different reviewers before it can be done or merged: the usual review, and a security review, by an agent that
 * reviews only security work (picks: review, scope: findings) or, without one, by the person.
 *
 * It holds agents only. The person, from the UI or the CLI, can still move any task anywhere.
 */

/** Globs matched against the paths a branch changes, lowercased. Editable in Settings. */
export const DEFAULT_SENSITIVE_PATHS = [
  "**/*auth*/**",
  "**/*auth*",
  "**/*login*",
  "**/*session*",
  "**/*password*",
  "**/*token*",
  "**/*secret*",
  "**/*crypt*",
  "**/*permission*",
  "**/*acl*",
  "**/*rbac*",
  "**/.env*",
  "**/*.pem",
  "**/*.key",
  ".github/**",
  "**/.gitlab-ci.yml",
  "**/dockerfile*",
  "**/docker-compose*.y*ml",
  "**/*.tf",
  "**/*.tfvars",
  "**/terraform/**",
  "**/k8s/**",
  "**/kubernetes/**",
  "**/helm/**",
  "**/package.json",
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/yarn.lock",
  "**/requirements*.txt",
  "**/poetry.lock",
  "**/pyproject.toml",
  "**/go.mod",
  "**/go.sum",
  "**/cargo.toml",
  "**/cargo.lock",
  "**/gemfile*",
  "**/pom.xml",
  "**/build.gradle*",
  // what agents load as instructions and settings: a change here steers every later run
  "**/.claude/**",
  "**/claude.md",
  "**/.gemini/**",
  "**/gemini.md",
  "**/.opencode/**",
  "**/opencode.json",
  "**/opencode.jsonc",
  "**/agents.md",
  "**/.mcp.json",
  "**/.codex/**",
  "**/.cursor/**",
  "**/.devcontainer/**",
];

export interface GateSettings {
  security_gate: boolean;
  sensitive_paths: string[];
}

/** Read straight from the runner's settings (runner.ts owns and validates them). */
export function gateSettings(): GateSettings {
  const s = board.getSetting<Partial<GateSettings>>("runner", {});
  return { security_gate: s.security_gate === true, sensitive_paths: s.sensitive_paths ?? DEFAULT_SENSITIVE_PATHS };
}

const escapeRe = (s: string) => s.replace(/[.+^${}()|[\]\\]/g, "\\$&");

/**
 * A glob as a regular expression over a whole path: `**` spans any number of folders, dot-folders included (unlike
 * path.matchesGlob, which skips them, so `.devcontainer/dockerfile` or `src/.auth/x` would slip by); `*` and `?` stay
 * within one folder; `{a,b}` is either.
 */
export function globToRegExp(glob: string): RegExp {
  const body = (g: string): string => {
    let re = "";
    for (let i = 0; i < g.length; i++) {
      const c = g[i];
      if (c === "*" && g[i + 1] === "*") {
        i++;
        if (g[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else if (c === "*") re += "[^/]*";
      else if (c === "?") re += "[^/]";
      else if (c === "{" && g.indexOf("}", i) > i) {
        const end = g.indexOf("}", i);
        re += `(?:${g
          .slice(i + 1, end)
          .split(",")
          .map(body)
          .join("|")})`;
        i = end;
      } else re += escapeRe(c);
    }
    return re;
  };
  return new RegExp(`^${body(glob)}$`, "s");
}

/** The changed paths that match a sensitive glob, compared in lowercase. */
export function sensitiveFiles(files: string[], globs: string[]): string[] {
  const pats = globs
    .map((g) => g.trim().toLowerCase())
    .filter(Boolean)
    .map(globToRegExp);
  return files.filter((f) => pats.some((re) => re.test(f.toLowerCase())));
}

/** A top-level task's repository, if its working directory is in one. */
function repoDir(root: board.Task): string | null {
  if (!root.workdir) return null;
  let dir: string;
  try {
    dir = localPath(root.workdir); // a repository on a server: its clone here
  } catch {
    return null;
  }
  return existsSync(dir) ? dir : null;
}

const gitIn = (dir: string, args: string[]) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
  });

const topOf = (taskId: number) => {
  let t = board.getTask(taskId) as board.Task;
  while (t.parent_id) t = board.getTask(t.parent_id) as board.Task;
  return t;
};

/** The commit a task's branch (its top-level task's `board/task-N`) points at, or null when it has none. */
export function branchHead(taskId: number): string | null {
  const root = topOf(taskId);
  const dir = repoDir(root);
  if (!dir) return null;
  try {
    return gitIn(dir, ["rev-parse", "--verify", "--quiet", `refs/heads/board/task-${root.id}^{commit}`]).trim() || null;
  } catch {
    return null;
  }
}

/** Shown, and gated, when the board cannot tell what a branch changes: an unknown change is treated as a sensitive one. */
export const UNKNOWN_CHANGES = "(the board could not list what this branch changes)";

/**
 * What a top-level task's branch changes, against the repository's checked-out branch. Null when there is nothing to
 * merge (no repository, or no branch). Paths come NUL-separated, never quoted (a quoted `"\303\251.yml"` would match
 * no glob), and renames count as a deletion plus an addition, so moving a sensitive file away is seen too.
 */
function changedOnBranch(root: board.Task): string[] | null {
  const dir = repoDir(root);
  if (!dir || !branchHead(root.id)) return null;
  try {
    const out = gitIn(dir, ["diff", "-z", "--no-renames", "--name-only", `HEAD...refs/heads/board/task-${root.id}`, "--"]);
    return out.split("\0").filter(Boolean);
  } catch {
    return [UNKNOWN_CHANGES];
  }
}

/** An agent that gives the second key: it reviews only security work. */
export function isSecurityReviewer(agent: string) {
  return loadAgents(AGENTS_DIR).some((a) => a.name === agent && a.enabled && a.picks === "review" && a.scope === "findings");
}
const anySecurityReviewer = () => loadAgents(AGENTS_DIR).some((a) => a.enabled && a.picks === "review" && a.scope === "findings");

/**
 * When a task reaches review: is it gated? Only top-level tasks in a git repository (their branch is what gets merged),
 * and not findings (a security reviewer reviews those already). Synchronous on purpose: it must be settled before a
 * reviewer can claim the task.
 */
export function checkGate(taskId: number) {
  const t = board.getTask(taskId) as board.Task;
  const files = t.status === "review" ? sensitiveNow(t) : null;
  const sensitive = files?.length ? JSON.stringify(files.slice(0, 50)) : null;
  board.db.prepare("UPDATE tasks SET sensitive = ?, approved_by = NULL, sec_approved_by = NULL, gate_sha = NULL WHERE id = ?").run(sensitive, taskId);
  if (sensitive && files) announce(taskId, files);
}

/** The sensitive files a task's branch changes now, for a task the gate applies to; null when it does not apply. */
function sensitiveNow(t: board.Task): string[] | null {
  const { security_gate, sensitive_paths } = gateSettings();
  if (!security_gate || t.parent_id || board.getTask(t.id).finding) return null;
  const changed = changedOnBranch(t);
  if (!changed) return null;
  return changed.includes(UNKNOWN_CHANGES) ? [UNKNOWN_CHANGES] : sensitiveFiles(changed, sensitive_paths);
}

function announce(taskId: number, files: string[]) {
  const list = files
    .slice(0, 8)
    .map((f) => `\`${f}\``)
    .join(", ");
  board.addMessage(
    taskId,
    "system",
    `Security gate: this branch changes sensitive files (${list}${files.length > 8 ? ` and ${files.length - 8} more` : ""}). It needs a review and a security review, by two different reviewers.`,
  );
  board.emit("task.gate", "system", taskId, { state: "required", files });
}

export type GateResult = { pass: true } | { pass: false; message: string };

/**
 * An approval of a gated task: a reviewer setting it done or asking to merge it. Records this reviewer's key, and lets
 * the change through only once both keys are there, from two different reviewers. Otherwise the task stays in review,
 * unclaimed, for the other key.
 */
export function approve(taskId: number, actor: string, opts: { trusted?: boolean } = {}): GateResult {
  let t = board.getTask(taskId) as board.Task;
  // the keys belong to a commit: look again at what the branch changes now, whatever happened since it entered review
  // (a task that never passed through review, a commit pushed in the meantime)
  const head = branchHead(taskId);
  const files = sensitiveNow(t);
  const sensitive = files?.length ? JSON.stringify(files.slice(0, 50)) : null;
  const moved = !!(t.gate_sha && head !== t.gate_sha && (t.approved_by || t.sec_approved_by));
  if (sensitive !== t.sensitive || moved) {
    board.db
      .prepare("UPDATE tasks SET sensitive = ?, approved_by = NULL, sec_approved_by = NULL, gate_sha = NULL WHERE id = ?")
      .run(sensitive, taskId);
    if (moved)
      board.addMessage(
        taskId,
        "system",
        `Security gate: the branch changed since the last key (now ${(head ?? "").slice(0, 7)}), so both keys are needed again.`,
      );
    else if (sensitive && files) announce(taskId, files);
    t = board.getTask(taskId) as board.Task;
  }
  if (!t.sensitive) return { pass: true };
  const security = actor === "human" ? true : isSecurityReviewer(actor);
  if (security ? t.approved_by === actor : t.sec_approved_by === actor)
    throw new board.BoardError(`${actor} already gave the other key on task ${taskId}: two different reviewers are needed`, 409);
  if (security) board.db.prepare("UPDATE tasks SET sec_approved_by = ?, gate_sha = ? WHERE id = ?").run(actor, head, taskId);
  else board.db.prepare("UPDATE tasks SET approved_by = ?, gate_sha = ? WHERE id = ?").run(actor, head, taskId);
  const now = board.getTask(taskId) as board.Task;
  board.emit("task.gate", actor, taskId, { state: security ? "security_approved" : "approved", by: actor });
  if (now.approved_by && now.sec_approved_by) return { pass: true };

  // wait in review, unclaimed, for the other key
  board.db.prepare("UPDATE tasks SET claimed_by = NULL, lease_until = NULL, updated_at = ? WHERE id = ?").run(Date.now(), taskId);
  if (security) {
    board.addMessage(taskId, "system", `Security review approved by ${actor}. Waiting for the review.`);
    return { pass: false, message: `Recorded your security approval of #${taskId}. It now waits for the usual review; do not change its status.` };
  }
  const who = anySecurityReviewer() ? "the security reviewer" : "@human";
  board.addMessage(taskId, "system", `Review approved by ${actor}. Waiting for a security review by ${who}, as the security gate requires.`);
  return {
    pass: false,
    message: `Recorded your approval of #${taskId}. It changes sensitive files, so it now waits for a security review; do not change its status.`,
  };
}

/** The person's security approval, from the task or from Needs you: their key, then done once the review is in too. */
export function approveAsPerson(taskId: number) {
  const r = approve(taskId, "human", { trusted: true });
  const t = board.getTask(taskId) as board.Task;
  if (r.pass && t.status === "review") board.updateTask(taskId, { status: "done" }, "human", "Security review approved.");
  return board.getTask(taskId);
}

/**
 * Review integrity, for top-level tasks (their branch is what gets merged; subtasks share it while work goes on):
 * a reviewer's approval counts for the commit it claimed. When a review starts, the board notes where the branch is.
 */
export function startReview(taskId: number) {
  const t = board.getTask(taskId) as board.Task;
  if (t.parent_id) return;
  board.db.prepare("UPDATE tasks SET review_sha = ? WHERE id = ?").run(branchHead(taskId), taskId);
}

/**
 * Before an agent's done or merge request: refused when the branch moved since its review started (a commit by the
 * reviewer itself, or by another run meanwhile), and the task goes back to the queue for a fresh review.
 */
export function checkReviewed(taskId: number, agent: string) {
  const t = board.getTask(taskId) as board.Task;
  if (t.parent_id || !t.review_sha) return;
  const head = branchHead(taskId);
  if (head === t.review_sha) return;
  board.db.prepare("UPDATE tasks SET claimed_by = NULL, lease_until = NULL, review_sha = NULL, updated_at = ? WHERE id = ?").run(Date.now(), taskId);
  board.addMessage(
    taskId,
    "system",
    `${agent}'s approval was refused: the branch moved from ${t.review_sha.slice(0, 7)} to ${(head ?? "nothing").slice(0, 7)} during the review. It waits for a new review.`,
  );
  if (t.status === "review") checkGate(taskId);
  throw new board.BoardError(
    `the branch changed during your review (${t.review_sha.slice(0, 7)} → ${(head ?? "none").slice(0, 7)}): the task waits for a new review; do not change it`,
    409,
  );
}
