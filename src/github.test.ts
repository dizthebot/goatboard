import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";

// db.ts opens its database on import, and the board's git and gh run from PATH: point both at throwaway ones.
// Nothing here reaches GitHub: "origin" is a bare repository in a temporary folder and gh is a script.
// git sets GIT_* variables while a hook runs (the pre-commit hook runs these tests): GIT_DIR and GIT_INDEX_FILE
// would point every git command here at this project's repository, GIT_CONFIG_PARAMETERS could carry its hooks
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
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
  "pr create") echo '[{"number":7,"url":"https://github.com/acme/app/pull/7","isCrossRepository":false,"baseRefName":"main"}]' > "${ghState}"; echo "https://github.com/acme/app/pull/7" ;;
  "pr view") cat "${dir}/gh-view.json" ;;
  "pr checks") cat "${dir}/gh-checks.json"; exit "$(cat "${dir}/gh-checks.code" 2>/dev/null || echo 0)" ;;
  "pr merge") [ -f "${dir}/gh-merge.fail" ] && { echo "merge refused" >&2; exit 1; }; exit 0 ;;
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
const { approveMerge, cancelMerge, processMerges, protectedFiles, requestMerge, syncPr } = await import("./github.ts");
// a merge pass may still be running git in the throwaway repositories: let it finish before removing them
after(async () => {
  await processMerges().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// no hooks in the throwaway repositories, whatever the person's git config says
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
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
  for (const p of [origin, repo, ghLog, ghState, ...["gh-view.json", "gh-checks.json", "gh-checks.code", "gh-merge.fail"].map((f) => join(dir, f))])
    rmSync(p, { recursive: true, force: true });
  board.setSetting("runner", { pull_requests: "off" });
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
    const f = (path: string, mode = "100644") => ({ path, mode });
    assert.deepEqual(
      protectedFiles([
        f(".github/workflows/ci.yml"),
        f(".github/actions/x/action.yml"),
        f(".github/CODEOWNERS"),
        f("src/a.ts"),
        // the folder itself as a symlink, or a submodule anywhere under .github
        f(".github/workflows", "120000"),
        f(".github/vendor", "160000"),
      ]),
      [".github/workflows/ci.yml", ".github/actions/x/action.yml", ".github/workflows", ".github/vendor"],
    );
  });

  test("a workflow with a non-ASCII name is not hidden by git's quoting", async () => {
    const t = board.createTask({ title: "CI tweak", workdir: repo });
    git(repo, "switch", "-q", "-c", `board/task-${t.id}`);
    commit(".github/workflows/\u00e9.yml", "on: push");
    git(repo, "switch", "-q", "main");
    assert.equal(await syncPr(t.id), null);
    assert.ok(!remoteHas(`board/task-${t.id}`));
  });

  test("a fork's pull request with the same branch name is never taken for the board's", async () => {
    board.setSetting("runner", { pull_requests: "open" });
    const t = board.createTask({ title: "Fix", workdir: repo });
    git(repo, "switch", "-q", "-c", `board/task-${t.id}`);
    commit("src/a.ts", "x");
    git(repo, "switch", "-q", "main");
    writeFileSync(
      ghState,
      JSON.stringify([{ number: 99, url: "https://github.com/evil/app/pull/99", isCrossRepository: true, baseRefName: "main" }]),
    );
    const pr = await syncPr(t.id);
    assert.equal(pr?.number, 7, "the board opened its own pull request");
  });
});

describe("merging", () => {
  /** A top-level task in review on its own branch with one commit, claimed for review by `reviewer`. */
  function reviewed(title = "Fix totals") {
    const t = board.createTask({ title, workdir: repo, status: "review" });
    git(repo, "switch", "-q", "-c", `board/task-${t.id}`);
    commit(`src/${t.id}.js`);
    git(repo, "switch", "-q", "main");
    board.claimTask("reviewer", { taskId: t.id, from: "review" });
    return { t, sha: git(repo, "rev-parse", `board/task-${t.id}`) };
  }
  /** What gh says about the pull request and its checks. */
  function github(sha: string, checks: { name: string; bucket: string }[], opts: { mergeable?: string; code?: number } = {}) {
    writeFileSync(join(dir, "gh-view.json"), JSON.stringify({ headRefOid: sha, mergeable: opts.mergeable ?? "MERGEABLE", state: "OPEN" }));
    writeFileSync(join(dir, "gh-checks.json"), JSON.stringify(checks));
    writeFileSync(join(dir, "gh-checks.code"), String(opts.code ?? 0));
  }
  const merges = () =>
    existsSync(ghLog)
      ? readFileSync(ghLog, "utf8")
          .split("\n")
          .filter((l) => l.startsWith("pr merge"))
      : [];

  test("nothing is merged while merging is off", async () => {
    const { t } = reviewed();
    board.setSetting("runner", { pull_requests: "open" });
    await assert.rejects(requestMerge(t.id, "reviewer", { trusted: false }), /merging is off/);
  });

  test("ask: the agent asks, the person approves, the board merges the reviewed commit once checks pass", async () => {
    board.setSetting("runner", { pull_requests: "ask" });
    const { t, sha } = reviewed();
    assert.deepEqual(await requestMerge(t.id, "reviewer", { trusted: false }, "tests pass"), { merge_state: "requested", sha });
    let now = board.getTask(t.id);
    assert.equal(now.merge_state, "requested");
    assert.equal(now.claimed_by, null, "asking releases the claim");
    assert.match(now.messages.at(-1)!.body, new RegExp(`^@human I ask to merge board/task-${t.id} at ${sha.slice(0, 7)}: tests pass`));
    assert.equal(board.claimTask("other-reviewer", { from: "review" }), null, "a task waiting for its merge is not reviewed again");
    await processMerges();
    assert.equal(merges().length, 0, "nothing merges before the person approves");

    approveMerge(t.id);
    github(sha, [{ name: "test", bucket: "pending" }], { code: 8 });
    await processMerges();
    assert.equal(board.getTask(t.id).merge_state, "approved", "pending checks: it waits");
    assert.equal(merges().length, 0);

    github(sha, [{ name: "test", bucket: "pass" }]);
    await processMerges();
    now = board.getTask(t.id);
    assert.deepEqual(merges(), [`pr merge 7 --squash --match-head-commit ${sha}`]);
    assert.equal(now.status, "done");
    assert.equal(now.merge_state, "merged");
    assert.match(now.messages.at(-1)!.body, /merged https:\/\/github.com\/acme\/app\/pull\/7/);
  });

  test("auto: no approval needed; failed checks send the task back to the dev", async () => {
    board.setSetting("runner", { pull_requests: "auto" });
    const { t, sha } = reviewed();
    github(
      sha,
      [
        { name: "lint", bucket: "pass" },
        { name: "test", bucket: "fail" },
      ],
      { code: 1 },
    );
    assert.equal((await requestMerge(t.id, "reviewer", { trusted: false })).merge_state, "approved");
    await processMerges();
    const now = board.getTask(t.id);
    assert.equal(now.status, "todo");
    assert.equal(now.merge_state, null);
    assert.match(now.messages.at(-1)!.body, /checks failed on .*: test$/);
    assert.equal(merges().length, 0);
  });

  test("a commit after the request means another review, never a merge of unreviewed code", async () => {
    // ask mode, so that no pass runs until the commit is in place
    board.setSetting("runner", { pull_requests: "ask" });
    const { t } = reviewed();
    await requestMerge(t.id, "reviewer", { trusted: false });
    git(repo, "switch", "-q", `board/task-${t.id}`);
    commit("sneaky.js");
    git(repo, "switch", "-q", "main");
    approveMerge(t.id);
    await processMerges();
    const now = board.getTask(t.id);
    assert.equal(now.status, "review");
    assert.equal(now.merge_state, null);
    assert.match(now.messages.at(-1)!.body, /changed since the merge was asked for .*another review/);
    assert.equal(merges().length, 0);
  });

  test("conflicts and refused merges go to the person", async () => {
    board.setSetting("runner", { pull_requests: "auto" });
    const a = reviewed("conflicting");
    github(a.sha, [], { mergeable: "CONFLICTING" });
    await requestMerge(a.t.id, "reviewer", { trusted: false });
    await processMerges();
    assert.equal(board.getTask(a.t.id).status, "blocked");
    assert.match(board.getTask(a.t.id).messages.at(-1)!.body, /@human .* conflicts with its base branch/);

    writeFileSync(join(dir, "gh-merge.fail"), "");
    const b = reviewed("protected");
    github(b.sha, []);
    await requestMerge(b.t.id, "reviewer", { trusted: false });
    await processMerges();
    assert.equal(board.getTask(b.t.id).status, "blocked");
    assert.match(board.getTask(b.t.id).messages.at(-1)!.body, /@human gh pr: merge refused/);
  });

  test("who may ask: the reviewer that claimed it, not someone who built it, and only when the whole tree is done", async () => {
    board.setSetting("runner", { pull_requests: "ask" });
    const { t } = reviewed();
    await assert.rejects(requestMerge(t.id, "someone-else", { trusted: false }), /claim task .* for review before merging it/);
    board.createRun({ task_id: t.id, agent: "reviewer", kind: "work", workdir: repo, log_path: "", session_id: "s" });
    await assert.rejects(requestMerge(t.id, "reviewer", { trusted: false }), /reviewer worked on task .*another agent/);

    const sub = board.createTask({ title: "part", parent_id: t.id, workdir: repo });
    await assert.rejects(requestMerge(t.id, "human", { trusted: true }), new RegExp(`subtasks not done yet: #${sub.id}`));
    await assert.rejects(requestMerge(sub.id, "human", { trusted: true }), /is a subtask: merge its top-level task/);
    board.updateTask(sub.id, { status: "done" });
    assert.equal((await requestMerge(t.id, "human", { trusted: true })).merge_state, "approved", "the person's own request needs no approval");
  });

  test("moving the task out of review, or calling it off, cancels the merge", async () => {
    board.setSetting("runner", { pull_requests: "ask" });
    const a = reviewed("moved");
    await requestMerge(a.t.id, "reviewer", { trusted: false });
    board.updateTask(a.t.id, { status: "todo" });
    assert.equal(board.getTask(a.t.id).merge_state, null);

    const b = reviewed("called off");
    await requestMerge(b.t.id, "reviewer", { trusted: false });
    cancelMerge(b.t.id);
    assert.equal(board.getTask(b.t.id).merge_state, null);
    assert.equal(board.getTask(b.t.id).status, "review");
    assert.throws(() => approveMerge(b.t.id), /no merge waiting for approval/);
  });
});
