import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

/**
 * What a run must not change in the repository it works in, whatever its tools let through: git's config (a planted
 * `core.sshCommand`, `credential.helper` or filter driver would run the next time the board itself calls git, with
 * the person's credentials), its hooks (they run on the person's next commit), the worktree's own config, and the
 * worktree's `.claude/`, `.cursor/`, `.gemini/`, `.opencode/`, `.github/copilot/` and `.github/hooks/` folders and its `.mcp.json` files
 * (settings, hooks and MCP servers the next run there would load). Agents are denied the obvious ways in (`git config`,
 * `git -c`, editing those folders), but some commands write files as a side effect (`git log
 * --output=…`), and a Codex sandbox can write the git folder its commits go to.
 *
 * So the runner takes a snapshot of these files before each run and compares after it: anything changed is put back,
 * a copy of what the run wrote is kept next to the run's log, and the person is told.
 */

export interface RepoSnapshot {
  files: Map<string, Saved | null>;
  dirs: string[];
}

const gitPath = (workdir: string, arg: string) =>
  String(
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", workdir, "rev-parse", "--path-format=absolute", arg], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15_000,
    }),
  ).trim();

interface Saved {
  data: Buffer;
  mode: number;
  link?: boolean;
}

/** A file's bytes and mode; for a symlink, where it points. */
const read = (p: string): Saved | null => {
  try {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return { data: Buffer.from(readlinkSync(p)), mode: 0, link: true };
    return st.isFile() ? { data: readFileSync(p), mode: st.mode & 0o777 } : null;
  } catch {
    return null;
  }
};

/** Every file under a folder (not following symlinks), up to a sane number. */
function listFiles(dir: string, out: string[] = [], depth = 0): string[] {
  if (depth > 6 || out.length > 2000) return out;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    const p = join(dir, n);
    try {
      if (lstatSync(p).isDirectory()) listFiles(p, out, depth + 1);
      else out.push(p);
    } catch {}
  }
  return out;
}

/** The files to watch for a run in this working directory, or null when it is not a git repository. */
export function snapshotRepo(workdir: string): RepoSnapshot | null {
  let common: string;
  let gitDir: string;
  try {
    common = gitPath(workdir, "--git-common-dir");
    gitDir = gitPath(workdir, "--git-dir");
  } catch {
    return null;
  }
  const dirs = [
    join(common, "hooks"),
    ...[".claude", ".cursor", ".gemini", ".opencode", ".github/copilot", ".github/hooks"].map((d) => join(workdir, d)),
  ];
  const files = [join(common, "config"), join(gitDir, "config.worktree"), join(workdir, ".mcp.json"), join(workdir, ".github", "mcp.json")];
  const paths = new Set([...files, ...dirs.flatMap((d) => listFiles(d))]);
  return { files: new Map([...paths].map((p) => [p, read(p)])), dirs };
}

/**
 * Compares the watched files with the snapshot and puts back what changed: a changed or deleted file gets its old
 * contents, a new one is removed. What the run wrote is kept in `keepDir`. Returns the paths it restored.
 */
export function restoreRepo(snap: RepoSnapshot, keepDir: string): string[] {
  const now = new Set([...snap.files.keys(), ...snap.dirs.flatMap((d) => listFiles(d))]);
  const changed: string[] = [];
  for (const p of now) {
    const before = snap.files.get(p) ?? null;
    const after = read(p);
    if (before === null && after === null) continue;
    if (before && after && before.data.equals(after.data) && before.mode === after.mode) continue;
    changed.push(p);
    if (after && !after.link) {
      const keep = join(keepDir, relative("/", p));
      mkdirSync(dirname(keep), { recursive: true, mode: 0o700 });
      try {
        copyFileSync(p, keep);
      } catch {}
    }
    try {
      if (before?.link) continue; // reported, not recreated: the person put that link there
      if (before) {
        rmSync(p, { force: true });
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, before.data);
        chmodSync(p, before.mode & 0o777);
      } else rmSync(p, { force: true });
    } catch {}
  }
  return changed;
}
