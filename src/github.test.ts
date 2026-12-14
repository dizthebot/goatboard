import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";

// db.ts opens its database on import, and the board's git and gh run from PATH: point both at throwaway ones.
// Nothing here reaches GitHub: "origin" is a bare repository in a temporary folder and gh is a script.
const dir = mkdtempSync(join(tmpdir(), "goatboard-gh-test-"));
process.env.BOARD_DB = join(dir, "board.db");
const bin = join(dir, "bin");
mkdirSync(bin);
const ghLog = join(dir, "gh.log");
const ghState = join(dir, "gh-prs.json");
writeFileSync(
  join(bin, "gh"),
  `#!/bin/bash
# fake gh: the default branch is main; pull requests live in a JSON file
echo "$*" >> "${ghLog}"
case "$1 $2" in
  "repo view") echo main ;;
  "pr list") cat "${ghState}" 2>/dev/null || echo "[]" ;;
  "pr create") echo '[{"number":7,"url":"https://github.com/acme/app/pull/7"}]' > "${ghState}"; echo "https://github.com/acme/app/pull/7" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
);
chmodSync(join(bin, "gh"), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;
for (const k of ["AUTHOR", "COMMITTER"]) {
  process.env[`GIT_${k}_NAME`] = "test";
  process.env[`GIT_${k}_EMAIL`] = "test@example.invalid";
}

const board = await import("./db.ts");
const { syncPr, protectedFiles } = await import("./github.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const origin = join(dir, "origin.git");
const repo = join(dir, "repo");

function commit(file: string, text = "x") {
  mkdirSync(join(repo, file, ".."), { recursive: true });
  writeFileSync(join(repo, file), text);
  git(repo, "add", file);
  git(repo, "commit", "-q", "-m", `change ${file}`);
}

beforeEach(() => {
  for (const t of board.listTasks()) if (!t.parent_id) board.deleteTask(t.id);
  for (const p of [origin, repo, ghLog, ghState]) rmSync(p, { recursive: true, force: true });
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "init", "-q", "-b", "main", repo);
  git(repo, "remote", "add", "origin", origin);
  commit("README.md", "hello");
  git(repo, "push", "-q", "origin", "main");
});

const remoteHas = (branch: string) => {
  try {
    git(origin, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
    return true;
  } catch {
    return false;
  }
};

describe("pull requests", () => {
  test("pushes the tree's branch, opens one pull request and records it", async () => {
    const t = board.createTask({ title: "Fix totals", description: "JPY rounds wrong", workdir: repo });
    git(repo, "switch", "-q", "-c", `board/task-${t.id}`);
    commit("src/totals.js");
    git(repo, "switch", "-q", "main");

    const pr = await syncPr(t.id);
    assert.equal(pr?.url, "https://github.com/acme/app/pull/7");
    assert.ok(remoteHas(`board/task-${t.id}`), "the branch is on origin");
    assert.equal(board.getTask(t.id).pr_url, pr?.url);
    assert.match(
      readFileSync(ghLog, "utf8"),
      new RegExp(`pr create --head board/task-${t.id} --base main --title Fix totals --body JPY rounds wrong`),
    );

    // a later sync pushes new commits to the same pull request instead of opening another
    git(repo, "switch", "-q", `board/task-${t.id}`);
    commit("src/more.js");
    git(repo, "switch", "-q", "main");
    await syncPr(t.id);
    assert.equal(readFileSync(ghLog, "utf8").match(/pr create/g)?.length, 1);
    assert.equal(git(origin, "rev-parse", `board/task-${t.id}`), git(repo, "rev-parse", `board/task-${t.id}`));
    assert.equal(board.getTask(t.id).messages.filter((m) => m.body.startsWith("Opened pull request")).length, 1);
  });

  test("does nothing for a branch without commits of its own, or a task without a repository", async () => {
    const t = board.createTask({ title: "Nothing yet", workdir: repo });
    git(repo, "branch", `board/task-${t.id}`);
    assert.equal(await syncPr(t.id), null);
    assert.equal(await syncPr(board.createTask({ title: "No repo" }).id), null);
    assert.ok(!remoteHas(`board/task-${t.id}`));
    assert.ok(!existsSync(ghState));
  });

  test("never pushes a branch that changes GitHub workflows, and says so to the person", async () => {
    const t = board.createTask({ title: "CI tweak", workdir: repo });
    git(repo, "switch", "-q", "-c", `board/task-${t.id}`);
    commit(".github/workflows/ci.yml", "on: push");
    git(repo, "switch", "-q", "main");
    assert.equal(await syncPr(t.id), null);
    assert.ok(!remoteHas(`board/task-${t.id}`));
    const last = board.getTask(t.id).messages.at(-1)!;
    assert.match(last.body, /^@human the board will not push .*\.github\/workflows\/ci\.yml/);
  });

  test("refuses to rewrite the remote branch: a push that would not fast-forward fails", async () => {
    const t = board.createTask({ title: "Diverged", workdir: repo });
    git(repo, "switch", "-q", "-c", `board/task-${t.id}`);
    commit("a.js");
    git(repo, "push", "-q", "origin", `board/task-${t.id}`);
    git(repo, "reset", "-q", "--hard", "main");
    commit("b.js");
    git(repo, "switch", "-q", "main");
    assert.equal(await syncPr(t.id), null);
    assert.match(board.getTask(t.id).messages.at(-1)!.body, /^@human could not push/);
  });

  test("workflows and actions are protected files; other .github files are not", () => {
    assert.deepEqual(protectedFiles([".github/workflows/ci.yml", ".github/actions/x/action.yml", ".github/CODEOWNERS", "src/a.ts"]), [
      ".github/workflows/ci.yml",
      ".github/actions/x/action.yml",
    ]);
  });
});
