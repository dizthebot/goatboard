/**
 * What a task's branch changes, for the task panel: the files, their line counts and their unified diffs.
 *
 * The diff is of the tree's branch (`board/task-N` of the top-level task) against where it left the repository's
 * branch, computed with the board's own git: no hooks, no fsmonitor, no external diff or textconv drivers (they are
 * commands the repository could configure), never quoted paths. While a merge waits, it is the commit that was
 * reviewed and would be merged, not whatever the branch points at now. Sizes are capped: a huge or binary file is only
 * listed. The diff is the repository's content: the UI shows it as text, never as HTML.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import * as board from "./db.ts";
import { gateSettings, sensitiveFiles } from "./gate.ts";
import { branchOf, GIT_REPO_VARS, repoOf, rootOf, worktreeOf } from "./github.ts";

const exec = promisify(execFile);

/** Files listed at most; past it the list is cut (`truncated`). */
export const MAX_FILES = 1000;
/** A file's diff is shown up to this many changed lines, and this many bytes. */
export const MAX_FILE_LINES = 3000;
export const MAX_FILE_BYTES = 256 * 1024;
/** All diffs together, in bytes: past it, the remaining files are only listed. */
export const MAX_TOTAL_BYTES = 2 * 1024 * 1024;

export type FileStatus = "added" | "deleted" | "modified" | "renamed" | "copied" | "type_changed";
/** Why a file's diff is not shown. */
export type Omitted = "binary" | "large" | "budget" | "submodule";

export interface DiffFile {
  path: string;
  /** for a rename or copy: where it came from */
  old_path?: string;
  status: FileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  /** a symlink, a submodule, or an executable: what the file is now (or was, when deleted) */
  mode: "file" | "executable" | "symlink" | "submodule";
  /** matches the security gate's sensitive paths */
  sensitive: boolean;
  /** the unified diff from its first hunk, or null with the reason */
  patch: string | null;
  omitted?: Omitted;
}

export interface TaskDiff {
  task_id: number;
  /** the top-level task whose branch this is: the task itself, or the top of its tree */
  root_id: number;
  branch: string;
  /** what the branch is compared with: the repository's branch, and the commit where they part */
  base: { ref: string; sha: string };
  /** the commit shown */
  head: string;
  /** while a merge waits: the reviewed commit (the one shown) and whether the branch has moved since */
  merge: { state: "requested" | "approved"; sha: string; branch_head: string; moved: boolean } | null;
  files: DiffFile[];
  additions: number;
  deletions: number;
  /** more files than MAX_FILES: the list is cut */
  truncated: boolean;
  /** files changed in the worktree but not committed: not part of the diff */
  uncommitted: number;
  worktree: string | null;
}

/** git for the board: the repository's hooks, fsmonitor and diff drivers never run, and paths are never quoted. */
async function git(cwd: string, args: string[], maxBuffer = 32 * 1024 * 1024): Promise<string> {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !GIT_REPO_VARS.includes(k))),
    GIT_TERMINAL_PROMPT: "0",
    NO_COLOR: "1",
  };
  const { stdout } = await exec(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false", "--literal-pathspecs", ...args],
    { cwd, env, timeout: 30_000, maxBuffer, encoding: "utf8" },
  );
  return stdout;
}

// a repository can set diff.relative or diff.orderFile: the whole tree, in git's order
const DIFF = ["--no-ext-diff", "--no-textconv", "--no-color", "--find-renames", "--no-relative", "-O/dev/null"];

const rev = async (repo: string, ref: string) => {
  try {
    return (await git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).trim() || null;
  } catch {
    return null;
  }
};

/** The branch the task's branch is compared with: the one checked out in the repository, else its default. */
async function baseRef(repo: string, branch: string): Promise<string | null> {
  const candidates: string[] = [];
  try {
    const cur = (await git(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim();
    if (cur && cur !== branch) candidates.push(cur);
  } catch {
    // a detached HEAD: try the default branch
  }
  try {
    candidates.push((await git(repo, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])).trim());
  } catch {
    // no remote default
  }
  candidates.push("main", "master");
  for (const c of candidates) if (c && c !== branch && (await rev(repo, c))) return c;
  return null;
}

const STATUS: Record<string, FileStatus> = { A: "added", D: "deleted", M: "modified", R: "renamed", C: "copied", T: "type_changed" };
const modeOf = (m: string): DiffFile["mode"] => (m === "160000" ? "submodule" : m === "120000" ? "symlink" : m === "100755" ? "executable" : "file");

/** `--raw -z`: ":old new sha sha S\0path\0" or, for renames and copies, ":… R087\0old\0new\0". */
export function parseRaw(out: string) {
  const parts = out.split("\0");
  const files: { path: string; old_path?: string; status: FileStatus; mode: DiffFile["mode"] }[] = [];
  for (let i = 0; i < parts.length; ) {
    const meta = parts[i].replace(/^\n/, "");
    if (!meta.startsWith(":")) break;
    const [oldMode, newMode, , , code] = meta.slice(1).split(" ");
    const letter = code[0];
    const two = letter === "R" || letter === "C";
    const status = STATUS[letter] ?? "modified";
    const mode = modeOf(status === "deleted" ? oldMode : newMode);
    if (two) files.push({ old_path: parts[i + 1], path: parts[i + 2], status, mode });
    else files.push({ path: parts[i + 1], status, mode });
    i += two ? 3 : 2;
  }
  return files;
}

/** `--numstat -z`: "add\tdel\tpath\0" or, for renames, "add\tdel\t\0old\0new\0"; "-\t-\t" for a binary file. */
export function parseNumstat(out: string) {
  const parts = out.split("\0");
  const rows: { path: string; additions: number; deletions: number; binary: boolean }[] = [];
  for (let i = 0; i < parts.length; ) {
    const m = /^\n?(-|\d+)\t(-|\d+)\t(.*)$/s.exec(parts[i]);
    if (!m) break;
    const binary = m[1] === "-";
    const row = { additions: binary ? 0 : Number(m[1]), deletions: binary ? 0 : Number(m[2]), binary };
    if (m[3] === "") {
      rows.push({ ...row, path: parts[i + 2] });
      i += 3;
    } else {
      rows.push({ ...row, path: m[3] });
      i += 1;
    }
  }
  return rows;
}

/** A file's unified diff from its first hunk: the header lines (index, modes, a/ and b/ names) are in the list already. */
export function hunks(patch: string): string {
  const at = patch.search(/^@@/m);
  return at < 0 ? "" : patch.slice(at).replace(/\n$/, "");
}

async function patchOf(repo: string, from: string, to: string, f: Pick<DiffFile, "path" | "old_path">): Promise<string | null> {
  try {
    const paths = f.old_path ? [f.old_path, f.path] : [f.path];
    return hunks(await git(repo, ["diff", ...DIFF, "--src-prefix=a/", "--dst-prefix=b/", from, to, "--", ...paths], MAX_FILE_BYTES * 4));
  } catch {
    return null;
  }
}

/** Runs `fn` over `items`, `n` at a time, in order. */
async function inBatches<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += n) await Promise.all(items.slice(i, i + n).map(fn));
}

/**
 * A task's changes, or null when it has none to show: no working directory, not a git repository, or no branch yet
 * (the runner creates it the first time an agent works on the tree).
 */
export async function taskDiff(taskId: number): Promise<TaskDiff | null> {
  const task = board.getTask(taskId);
  const root = rootOf(taskId);
  const repo = await repoOf(root);
  if (!repo) return null;
  const branch = branchOf(root.id);
  const branchHead = await rev(repo, `refs/heads/${branch}`);
  if (!branchHead) return null;

  const waiting = (root.merge_state === "requested" || root.merge_state === "approved") && root.merge_sha ? await rev(repo, root.merge_sha) : null;
  const head = waiting ?? branchHead;
  const ref = await baseRef(repo, branch);
  if (!ref) return null;
  const baseSha = (await git(repo, ["merge-base", ref, head]).catch(() => "")).trim();
  if (!baseSha) return null;

  const [raw, numstat] = await Promise.all([
    git(repo, ["diff", ...DIFF, "-z", "--raw", "--no-abbrev", baseSha, head, "--"]),
    git(repo, ["diff", ...DIFF, "-z", "--numstat", baseSha, head, "--"]),
  ]);
  const listed = parseRaw(raw);
  const counts = new Map(parseNumstat(numstat).map((r) => [r.path, r]));
  const globs = gateSettings().sensitive_paths;
  const truncated = listed.length > MAX_FILES;
  const files: DiffFile[] = listed.slice(0, MAX_FILES).map((f) => {
    const c = counts.get(f.path) ?? { additions: 0, deletions: 0, binary: false };
    const paths = f.old_path ? [f.old_path, f.path] : [f.path];
    return {
      ...f,
      additions: c.additions,
      deletions: c.deletions,
      binary: c.binary,
      sensitive: sensitiveFiles(paths, globs).length > 0,
      patch: null,
    };
  });

  // each file's diff, but not of what can't be read as text or is too big to read
  let budget = MAX_TOTAL_BYTES;
  const wanted: DiffFile[] = [];
  for (const f of files) {
    if (f.mode === "submodule") f.omitted = "submodule";
    else if (f.binary) f.omitted = "binary";
    else if (f.additions + f.deletions > MAX_FILE_LINES) f.omitted = "large";
    else wanted.push(f);
  }
  await inBatches(wanted, 8, async (f) => {
    const p = await patchOf(repo, baseSha, head, f);
    if (p == null || p.length > MAX_FILE_BYTES) f.omitted = "large";
    else f.patch = p;
  });
  // the total cap, in the list's order: later files are only listed
  for (const f of files) {
    if (f.patch == null) continue;
    if (f.patch.length > budget) {
      f.patch = null;
      f.omitted = "budget";
    } else budget -= f.patch.length;
  }

  const wt = worktreeOf(root);
  let uncommitted = 0;
  if (wt && existsSync(wt)) {
    try {
      uncommitted = (await git(wt, ["status", "--porcelain", "-z", "--untracked-files=normal"])).split("\0").filter(Boolean).length;
    } catch {
      // not a worktree any more
    }
  }

  return {
    task_id: task.id,
    root_id: root.id,
    branch,
    base: { ref, sha: baseSha },
    head,
    merge: waiting ? { state: root.merge_state as "requested" | "approved", sha: head, branch_head: branchHead, moved: head !== branchHead } : null,
    files,
    additions: files.reduce((a, f) => a + f.additions, 0),
    deletions: files.reduce((a, f) => a + f.deletions, 0),
    truncated,
    uncommitted,
    worktree: wt && existsSync(wt) ? wt : null,
  };
}
