import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

// git's hook variables would point the commands below at the repository being committed (see runner.test.ts)
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
const dir = mkdtempSync(join(tmpdir(), "goatboard-diff-"));
process.env.BOARD_DB = join(dir, "board.db");
process.env.BOARD_AGENTS_DIR = join(dir, "agents");
mkdirSync(process.env.BOARD_AGENTS_DIR);

const board = await import("./db.ts");
const diff = await import("./diff.ts");
const { worktreeOf } = await import("./github.ts");
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
  }).trim();

const write = (repo: string, files: Record<string, string>) => {
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(join(repo, p, ".."), { recursive: true });
    writeFileSync(join(repo, p), body);
  }
};

/** A repository on main with `before`, and a task whose branch commits `change` (then returns to main). */
function setup(before: Record<string, string>, change: (repo: string) => void) {
  const repo = mkdtempSync(join(dir, "repo-"));
  git(repo, "init", "-q", "-b", "main");
  write(repo, before);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  const t = board.createTask({ title: "Change things", workdir: repo });
  git(repo, "checkout", "-q", "-b", `board/task-${t.id}`);
  change(repo);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "change");
  git(repo, "checkout", "-q", "main");
  return { repo, t };
}

const byPath = (d: Awaited<ReturnType<typeof diff.taskDiff>>) => new Map(d!.files.map((f) => [f.path, f]));

describe("a task's changes", () => {
  test("files with their status, line counts and diffs, against where the branch left main", async () => {
    const { repo, t } = setup({ "src/app.ts": "one\ntwo\nthree\n", "old.txt": "a\nb\nc\nd\ne\n", "gone.md": "bye\n" }, (r) => {
      write(r, { "src/app.ts": "one\nTWO\nthree\nfour\n", "src/new file é.ts": "hi\n", "img.bin": "\0\x01\x02" });
      git(r, "mv", "old.txt", "moved.txt");
      rmSync(join(r, "gone.md"));
    });
    // main moves on after the branch left it: its changes are not the task's
    write(repo, { "later-on-main.txt": "x\n" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "main moves");

    const d = (await diff.taskDiff(t.id))!;
    assert.equal(d.branch, `board/task-${t.id}`);
    assert.equal(d.base.ref, "main");
    assert.equal(d.head, git(repo, "rev-parse", `board/task-${t.id}`));
    assert.equal(d.merge, null);
    const f = byPath(d);
    assert.deepEqual([...f.keys()].sort(), ["gone.md", "img.bin", "moved.txt", "src/app.ts", "src/new file é.ts"]);
    assert.ok(!f.has("later-on-main.txt"));

    const app = f.get("src/app.ts")!;
    assert.deepEqual([app.status, app.additions, app.deletions], ["modified", 2, 1]);
    assert.equal(app.patch, "@@ -1,3 +1,4 @@\n one\n-two\n+TWO\n three\n+four");
    assert.equal(f.get("src/new file é.ts")?.status, "added", "paths are never quoted");
    assert.deepEqual([f.get("moved.txt")?.status, f.get("moved.txt")?.old_path, f.get("moved.txt")?.patch], ["renamed", "old.txt", ""]);
    assert.equal(f.get("gone.md")?.status, "deleted");
    assert.deepEqual([f.get("img.bin")?.binary, f.get("img.bin")?.patch, f.get("img.bin")?.omitted], [true, null, "binary"]);
    assert.equal(d.additions, 3);
    assert.equal(d.deletions, 2);
  });

  test("a subtask shows its tree's branch", async () => {
    const { t } = setup({ "a.txt": "a\n" }, (r) => write(r, { "a.txt": "b\n" }));
    const sub = board.createTask({ title: "Part", parent_id: t.id });
    const d = (await diff.taskDiff(sub.id))!;
    assert.equal(d.task_id, sub.id);
    assert.equal(d.root_id, t.id);
    assert.equal(d.files[0].path, "a.txt");
  });

  test("sensitive files are marked, by the gate's globs, renames by either name", async () => {
    const { t } = setup({ "Dockerfile.old": "FROM x\n" }, (r) => {
      write(r, { ".github/workflows/ci.yml": "on: push\n", "src/auth/login.ts": "x\n", "README.md": "hi\n" });
      git(r, "mv", "Dockerfile.old", "notes.txt");
    });
    const f = byPath(await diff.taskDiff(t.id));
    assert.equal(f.get(".github/workflows/ci.yml")?.sensitive, true);
    assert.equal(f.get("src/auth/login.ts")?.sensitive, true);
    assert.equal(f.get("README.md")?.sensitive, false);
    assert.equal(f.get("notes.txt")?.sensitive, true, "moving a Dockerfile away is sensitive too");
  });

  test("while a merge waits, the reviewed commit, and whether the branch moved since", async () => {
    const { repo, t } = setup({ "a.txt": "a\n" }, (r) => write(r, { "a.txt": "reviewed\n" }));
    const reviewed = git(repo, "rev-parse", `board/task-${t.id}`);
    board.setMerge(t.id, { state: "requested", by: "reviewer", sha: reviewed }, "reviewer");
    let d = (await diff.taskDiff(t.id))!;
    assert.deepEqual(d.merge, { state: "requested", sha: reviewed, branch_head: reviewed, moved: false });

    git(repo, "checkout", "-q", `board/task-${t.id}`);
    write(repo, { "a.txt": "changed after the review\n", "b.txt": "new\n" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "after review");
    git(repo, "checkout", "-q", "main");
    d = (await diff.taskDiff(t.id))!;
    assert.equal(d.head, reviewed, "what would be merged, not the branch");
    assert.equal(d.merge?.moved, true);
    assert.equal(d.merge?.branch_head, git(repo, "rev-parse", `board/task-${t.id}`));
    assert.deepEqual(
      d.files.map((f) => f.path),
      ["a.txt"],
    );
    assert.match(d.files[0].patch!, /\+reviewed/);
  });

  test("big files are only listed, and the total is capped", async () => {
    const big = Array.from({ length: diff.MAX_FILE_LINES + 1 }, (_, i) => `line ${i}`).join("\n");
    const { t } = setup({ "keep.txt": "k\n" }, (r) => write(r, { "big.txt": big, "small.txt": "s\n" }));
    const f = byPath(await diff.taskDiff(t.id));
    assert.deepEqual([f.get("big.txt")?.patch, f.get("big.txt")?.omitted, f.get("big.txt")?.additions], [null, "large", diff.MAX_FILE_LINES + 1]);
    assert.equal(f.get("small.txt")?.patch, "@@ -0,0 +1 @@\n+s");
  });

  test("the repository's diff drivers, external diff and hooks never run", async () => {
    const marker = join(dir, "driver-ran");
    // attributes are read from the checked-out tree: main has them
    const { repo, t } = setup({ "a.txt": "a\n", ".gitattributes": "*.txt diff=evil\n" }, (r) => write(r, { "a.txt": "b\n" }));
    git(repo, "config", "diff.evil.textconv", `touch ${marker}; cat`);
    git(repo, "config", "diff.external", `touch ${marker}`);
    git(repo, "config", "diff.relative", "true");
    const d = (await diff.taskDiff(t.id))!;
    assert.match(d.files.find((f) => f.path === "a.txt")!.patch!, /^@@ -1 \+1 @@\n-a\n\+b$/);
    assert.throws(() => execFileSync("test", ["-e", marker]), "no driver ran");
    // and they would have: git's own diff runs the textconv driver
    git(repo, "diff", `main`, `board/task-${t.id}`);
    execFileSync("test", ["-e", marker]);
  });

  test("symlinks are marked; uncommitted changes in the worktree are counted", async () => {
    const { repo, t } = setup({ "a.txt": "a\n" }, (r) => symlinkSync("a.txt", join(r, "link")));
    const wt = worktreeOf(board.getTask(t.id))!;
    git(repo, "worktree", "add", "-q", wt, `board/task-${t.id}`);
    try {
      write(wt, { "a.txt": "edited\n", "scratch.txt": "x\n" });
      const d = (await diff.taskDiff(t.id))!;
      assert.equal(d.files.find((f) => f.path === "link")?.mode, "symlink");
      assert.equal(d.uncommitted, 2);
      assert.equal(d.worktree, wt);
    } finally {
      git(repo, "worktree", "remove", "--force", wt);
    }
  });

  test("nothing to show without a repository or a branch", async () => {
    assert.equal(await diff.taskDiff(board.createTask({ title: "No workdir" }).id), null);
    const repo = mkdtempSync(join(dir, "repo-"));
    git(repo, "init", "-q", "-b", "main");
    write(repo, { "a.txt": "a\n" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    assert.equal(await diff.taskDiff(board.createTask({ title: "No branch yet", workdir: repo }).id), null);
  });
});

describe("parsing git's output", () => {
  test("raw and numstat records, renames included", () => {
    const raw = [":100644 100644 a b M", "x.ts", ":000000 120000 a b A", "l", ":100644 100644 a b R091", "old", "new", ""].join("\0");
    assert.deepEqual(diff.parseRaw(raw), [
      { path: "x.ts", status: "modified", mode: "file" },
      { path: "l", status: "added", mode: "symlink" },
      { path: "new", old_path: "old", status: "renamed", mode: "file" },
    ]);
    const num = ["3\t1\tx.ts", "-\t-\tbin", "0\t0\t", "old", "new", ""].join("\0");
    assert.deepEqual(diff.parseNumstat(num), [
      { path: "x.ts", additions: 3, deletions: 1, binary: false },
      { path: "bin", additions: 0, deletions: 0, binary: true },
      { path: "new", additions: 0, deletions: 0, binary: false },
    ]);
    assert.equal(diff.hunks("diff --git a/x b/x\nindex 1..2\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n"), "@@ -1 +1 @@\n-a\n+b");
  });
});
