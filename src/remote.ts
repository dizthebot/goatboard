import { execFile } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

/**
 * Repositories on another machine. A task whose workdir is `ssh://[user@]host[:port]/path/to/repo` works on a clone
 * the board keeps of it (its mirror), with the person's own SSH keys and configuration: the worktree, the agent runs,
 * the guard, the diff and the security gate all happen on that clone, on this machine, as for any local repository.
 * What goes back to the server is the task's `board/task-N` branch, pushed like a pull request's branch.
 *
 * Only hosts the person lists in BOARD_SSH_HOSTS: agents can create tasks, and a task's workdir must not make the
 * board connect to any machine the person's keys open.
 */

const exec = promisify(execFile);

/** Where the clones live. */
export const MIRRORS = resolve(process.env.BOARD_MIRRORS_DIR ?? join(import.meta.dirname, "..", ".mirrors"));

export interface SshTarget {
  user?: string;
  host: string;
  port?: number;
  /** absolute path on the remote machine */
  path: string;
}

/** A host or user name: never read as an option by ssh, and nothing but a name. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;

export const isRemote = (p: string | null | undefined): boolean => !!p && /^ssh:\/\//i.test(p.trim());

/** ssh://[user@]host[:port]/absolute/path, or null when it is not one. */
export function parseSsh(url: string): SshTarget | null {
  const m = /^ssh:\/\/(?:([^@/\s]+)@)?([^:/\s]+)(?::(\d{1,5}))?(\/[^\s]*)$/i.exec(url.trim());
  if (!m) return null;
  const [, user, host, port, raw] = m;
  if ((user && !NAME.test(user)) || !NAME.test(host)) return null;
  const n = port ? Number(port) : undefined;
  if (n !== undefined && (n < 1 || n > 65535)) return null;
  let path: string;
  try {
    path = decodeURIComponent(raw);
  } catch {
    return null;
  }
  path = path.replace(/\/+$/, "").replace(/\/{2,}/g, "/");
  const parts = path.split("/").slice(1);
  if (!parts.length || parts.some((p) => !p || p === "." || p === ".." || p.includes("\\") || [...p].some((c) => c.charCodeAt(0) < 0x20)))
    return null;
  return { user, host: host.toLowerCase(), port: n, path };
}

/** The canonical URL of a target: what the board hands git, built from parts it checked. */
export const sshUrl = (t: SshTarget) =>
  `ssh://${t.user ? `${t.user}@` : ""}${t.host}${t.port ? `:${t.port}` : ""}${t.path.split("/").map(encodeURIComponent).join("/")}`;

/** The hosts the person allows, from BOARD_SSH_HOSTS (comma-separated, case-insensitive). */
export const sshHosts = (env: NodeJS.ProcessEnv = process.env) =>
  (env.BOARD_SSH_HOSTS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

/** The target of a remote workdir, checked: a valid ssh:// URL to a host in BOARD_SSH_HOSTS. Throws otherwise. */
export function sshTarget(workdir: string, env: NodeJS.ProcessEnv = process.env): SshTarget {
  const t = parseSsh(workdir);
  if (!t) throw new Error(`not a repository URL the board can use: ${workdir} (expected ssh://[user@]host[:port]/path/to/repo)`);
  if (!sshHosts(env).includes(t.host)) throw new Error(`${t.host} is not in BOARD_SSH_HOSTS: the person has to allow it first`);
  return t;
}

/** The mirror of a remote workdir: one per host, port and path, named after the repository like its worktrees. */
export const mirrorOf = (t: SshTarget) => join(MIRRORS, t.port ? `${t.host}-${t.port}` : t.host, ...t.path.split("/").slice(1));

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** Whether a repository folder is one of the board's mirrors (as the disk sees them: git reports real paths). */
export const isMirror = (repo: string) => real(repo).startsWith(`${real(MIRRORS)}/`);

/**
 * Where a task's workdir is on this machine: the mirror of an ssh:// one (whether or not it has been cloned yet), the
 * folder itself otherwise. Throws for an ssh:// workdir the board may not use.
 */
export function localPath(workdir: string): string {
  if (isRemote(workdir)) return mirrorOf(sshTarget(workdir));
  return resolve(workdir.replace(/^~(?=\/|$)/, homedir()));
}

/** git for the board's own clones: no hooks, no prompts, ssh that never asks for a password or a host key. */
export const SSH_COMMAND = "ssh -o BatchMode=yes -o ConnectTimeout=15";
const gitEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY)$/.test(k))),
  GIT_TERMINAL_PROMPT: "0",
});

/** The clone is not there yet: the task waits, without counting an attempt. */
export class MirrorPending extends Error {}

const cloning = new Map<string, Promise<void>>();
const failed = new Map<string, string>();

/**
 * The mirror of a remote workdir, ready to work in. The first time, it starts cloning in the background and throws
 * MirrorPending; a failed clone throws its error once, and is tried again the next time.
 */
export function ensureMirror(workdir: string): string {
  const t = sshTarget(workdir);
  const dir = mirrorOf(t);
  if (existsSync(join(dir, ".git"))) return dir;
  const err = failed.get(dir);
  if (err) {
    failed.delete(dir);
    throw new Error(`could not clone ${sshUrl(t)}: ${err}`);
  }
  if (!cloning.has(dir)) {
    const p = clone(sshUrl(t), dir)
      .catch((e: Error & { stderr?: string }) => {
        failed.set(dir, (e.stderr || e.message).trim().split("\n").slice(-3).join(" "));
      })
      .finally(() => cloning.delete(dir));
    cloning.set(dir, p);
  }
  throw new MirrorPending(`cloning ${sshUrl(t)}: the task starts once the clone is done`);
}

/** Waits for the clones in progress (tests, shutdown). */
export const mirrorsSettled = () => Promise.all([...cloning.values()]);

/** Clones into a temporary folder and renames it: a clone cut short never looks ready. */
async function clone(url: string, dir: string) {
  mkdirSync(dirname(dir), { recursive: true });
  const tmp = `${dir}.cloning-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  try {
    await exec(
      "git",
      ["-c", "core.hooksPath=/dev/null", "clone", "--quiet", "--no-tags", "--config", `core.sshCommand=${SSH_COMMAND}`, "--", url, tmp],
      { env: gitEnv(), timeout: 30 * 60_000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" },
    );
    renameSync(tmp, dir);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
