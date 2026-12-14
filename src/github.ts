import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import * as board from "./db.ts";

/**
 * Pull requests for the board's branches. Agents never push or call GitHub themselves: the board does, with the
 * credentials of the person running it, and only for a task's own `board/task-N` branch.
 */

const exec = promisify(execFile);

/** What the board does on GitHub: nothing, or open a pull request when a task reaches review. */
export const PR_MODES = ["off", "open"] as const;
export type PrMode = (typeof PR_MODES)[number];

/** Files a pushed branch may not change: a workflow on a pushed branch runs with the repository's secrets. */
const PROTECTED = [/^\.github\/workflows\//, /^\.github\/actions\//];

const ENV = { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1" };

async function cmd(bin: string, args: string[], cwd: string): Promise<string> {
  try {
    const { stdout } = await exec(bin, args, { cwd, env: { ...ENV, PATH: process.env.PATH }, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
    return stdout.trim();
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    const detail = (err.stderr || err.message).trim().split("\n").slice(-3).join(" ");
    throw new Error(`${bin} ${args[0]}: ${detail}`);
  }
}

/** git for the board itself: the repository's hooks and fsmonitor never run with the board's rights. */
const git = (cwd: string, args: string[]) => cmd("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], cwd);
const gh = (cwd: string, args: string[]) => cmd("gh", args, cwd);

export const branchOf = (rootId: number) => `board/task-${rootId}`;

/** The task at the top of a task's tree: its branch and pull request are the tree's. */
export function rootOf(taskId: number): board.Task {
  let t = board.getTask(taskId) as board.Task;
  while (t.parent_id) t = board.getTask(t.parent_id) as board.Task;
  return t;
}

/** The repository a tree works in, or null when it has none (no working directory, or not a git repository). */
export async function repoOf(root: board.Task): Promise<string | null> {
  if (!root.workdir) return null;
  const dir = resolve(root.workdir.replace(/^~(?=\/|$)/, homedir()));
  if (!existsSync(dir)) return null;
  try {
    return (await git(dir, ["rev-parse", "--show-toplevel"])) || null;
  } catch {
    return null;
  }
}

/** The branch pull requests go into: the GitHub repository's default branch. */
export const baseBranch = (repo: string) => gh(repo, ["repo", "view", "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"]);

/** Files the branch changes against the base, as of the last fetch. */
export async function changedFiles(repo: string, base: string, branch: string): Promise<string[]> {
  const out = await git(repo, ["diff", "--name-only", `origin/${base}...${branch}`]);
  return out ? out.split("\n") : [];
}

export const protectedFiles = (files: string[]) => files.filter((f) => PROTECTED.some((re) => re.test(f)));

export interface Pr {
  number: number;
  url: string;
}

export async function findPr(repo: string, branch: string): Promise<Pr | null> {
  const out = await gh(repo, ["pr", "list", "--head", branch, "--state", "open", "--json", "number,url", "--limit", "1"]);
  const list = JSON.parse(out || "[]") as Pr[];
  return list[0] ?? null;
}

/**
 * Pushes a tree's branch and opens its pull request if it has none. Nothing happens when the branch has no
 * commits of its own. Refused, with a message mentioning @human, when the push would not fast-forward or the
 * branch changes GitHub workflows.
 */
async function sync(rootId: number): Promise<Pr | null> {
  const root = board.getTask(rootId) as board.Task;
  const repo = await repoOf(root);
  if (!repo) return null;
  const branch = branchOf(rootId);
  try {
    await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  } catch {
    return null;
  }
  const say = (body: string) => board.addMessage(rootId, "system", body);
  try {
    const base = await baseBranch(repo);
    await git(repo, ["fetch", "--quiet", "origin", `refs/heads/${base}:refs/remotes/origin/${base}`]);
    const ahead = Number(await git(repo, ["rev-list", "--count", `origin/${base}..${branch}`]));
    if (!ahead) return null;
    const blocked = protectedFiles(await changedFiles(repo, base, branch));
    if (blocked.length) {
      say(
        `@human the board will not push ${branch}: it changes ${blocked.join(", ")}. A workflow on a pushed branch runs with the repository's secrets, so push it yourself after reading it.`,
      );
      return null;
    }
    // never forced: a push that would rewrite the remote branch is refused by git
    await git(repo, ["push", "--quiet", "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
    const existing = await findPr(repo, branch);
    if (existing) {
      if (existing.url !== root.pr_url) board.setPrUrl(rootId, existing.url);
      return existing;
    }
    const body = `${root.description || root.title}\n\n---\nOpened by GoatBoard for task #${rootId}.`;
    const url = (await gh(repo, ["pr", "create", "--head", branch, "--base", base, "--title", root.title, "--body", body])).split("\n").pop()!;
    board.setPrUrl(rootId, url);
    say(`Opened pull request ${url}`);
    const n = Number(url.match(/\/pull\/(\d+)/)?.[1]);
    return { number: n, url };
  } catch (e) {
    say(`@human could not push ${branch} or open its pull request: ${(e as Error).message}`);
    return null;
  }
}

const queue = new Map<number, Promise<unknown>>();

/** One sync at a time per tree; a call while one runs waits for it and then syncs again. */
export function syncPr(rootId: number): Promise<Pr | null> {
  const prev = queue.get(rootId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => sync(rootId));
  queue.set(rootId, next);
  next.finally(() => queue.get(rootId) === next && queue.delete(rootId)).catch(() => {});
  return next;
}
