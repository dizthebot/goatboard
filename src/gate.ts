import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { matchesGlob, resolve } from "node:path";
import { AGENTS_DIR, loadAgents } from "./agents.ts";
import * as board from "./db.ts";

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

/** The changed paths that match a sensitive glob. */
export function sensitiveFiles(files: string[], globs: string[]): string[] {
  const pats = globs.map((g) => g.trim().toLowerCase()).filter(Boolean);
  return files.filter((f) => pats.some((g) => matchesGlob(f.toLowerCase(), g)));
}

/** What a top-level task's branch changes, against the repository's checked-out branch. Null without a git repository. */
function changedOnBranch(root: board.Task): string[] | null {
  if (!root.workdir) return null;
  const dir = resolve(root.workdir.replace(/^~(?=\/|$)/, homedir()));
  if (!existsSync(dir)) return null;
  const git = (args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", dir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15_000,
    }).trim();
  try {
    const out = git(["diff", "--name-only", `HEAD...board/task-${root.id}`]);
    return out ? out.split("\n") : [];
  } catch {
    return null;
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
  const { security_gate, sensitive_paths } = gateSettings();
  let files: string[] | null = null;
  if (security_gate && !t.parent_id && t.status === "review" && !board.getTask(taskId).finding) {
    const changed = changedOnBranch(t);
    if (changed) files = sensitiveFiles(changed, sensitive_paths);
  }
  const sensitive = files?.length ? JSON.stringify(files.slice(0, 50)) : null;
  board.db.prepare("UPDATE tasks SET sensitive = ?, approved_by = NULL, sec_approved_by = NULL WHERE id = ?").run(sensitive, taskId);
  if (sensitive && files) {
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
}

export type GateResult = { pass: true } | { pass: false; message: string };

/**
 * An approval of a gated task: a reviewer setting it done or asking to merge it. Records this reviewer's key, and lets
 * the change through only once both keys are there, from two different reviewers. Otherwise the task stays in review,
 * unclaimed, for the other key.
 */
export function approve(taskId: number, actor: string, opts: { trusted?: boolean } = {}): GateResult {
  const t = board.getTask(taskId) as board.Task;
  if (!t.sensitive) return { pass: true };
  const security = actor === "human" ? true : isSecurityReviewer(actor);
  if (security ? t.approved_by === actor : t.sec_approved_by === actor)
    throw new board.BoardError(`${actor} already gave the other key on task ${taskId}: two different reviewers are needed`, 409);
  if (security) board.db.prepare("UPDATE tasks SET sec_approved_by = ? WHERE id = ?").run(actor, taskId);
  else board.db.prepare("UPDATE tasks SET approved_by = ? WHERE id = ?").run(actor, taskId);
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
