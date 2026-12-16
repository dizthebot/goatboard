import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";

// db.ts opens its database on import, and the board's git and glab run from PATH: point both at throwaway ones.
// Nothing here reaches GitLab: "origin" is a bare repository in a temporary folder that git reaches through
// url.<path>.insteadOf, so its configured URL is a GitLab one, and glab is a script.
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
const dir = mkdtempSync(join(tmpdir(), "goatboard-gitlab-test-"));
process.env.BOARD_DB = join(dir, "board.db");
const bin = join(dir, "bin");
mkdirSync(bin);
const log = join(dir, "glab.log");
const mrs = join(dir, "mrs.json");
const view = join(dir, "mr.json");
writeFileSync(
  join(bin, "glab"),
  `#!/usr/bin/env node
// fake glab api: the project acme/app on gitlab.example.com, its default branch is main, merge requests in a JSON file
const fs = require("node:fs");
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + "\\n");
const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : undefined);
const method = at("--method") ?? "GET";
const fields = Object.fromEntries(a.flatMap((x, i) => (a[i - 1] === "-f" ? [x.split(/=(.*)/s).slice(0, 2)] : [])));
const endpoint = a.find((x, i) => i > 0 && !x.startsWith("-") && !["--hostname", "--method", "-f"].includes(a[i - 1]));
const p = "projects/acme%2Fapp";
const out = (o) => process.stdout.write(JSON.stringify(o));
if (a[0] !== "api" || at("--hostname") !== "gitlab.example.com") { process.stderr.write("unexpected: " + a.join(" ")); process.exit(1); }
if (endpoint === p) out({ default_branch: "main" });
else if (endpoint.startsWith(p + "/merge_requests?") && method === "GET") out(fs.existsSync(${JSON.stringify(mrs)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(mrs)}, "utf8")) : []);
else if (endpoint === p + "/merge_requests" && method === "POST") {
  const mr = { iid: 7, web_url: "https://gitlab.example.com/acme/app/-/merge_requests/7", source_project_id: 1, target_project_id: 1, target_branch: fields.target_branch };
  fs.writeFileSync(${JSON.stringify(mrs)}, JSON.stringify([mr]));
  out(mr);
} else if (endpoint === p + "/merge_requests/7" && method === "GET") process.stdout.write(fs.readFileSync(${JSON.stringify(view)}, "utf8"));
else if (endpoint === p + "/merge_requests/7/merge" && method === "PUT") {
  if (fs.existsSync(${JSON.stringify(join(dir, "merge.fail"))})) { process.stderr.write("405 Method Not Allowed"); process.exit(1); }
  out({ state: "merged" });
} else { process.stderr.write("unexpected: " + a.join(" ")); process.exit(1); }
`,
);
chmodSync(join(bin, "glab"), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;
for (const k of ["AUTHOR", "COMMITTER"]) {
  process.env[`GIT_${k}_NAME`] = "test";
  process.env[`GIT_${k}_EMAIL`] = "test@example.invalid";
}

const board = await import("./db.ts");
const { forgeOf, processMerges, protectedFiles, requestMerge, syncPr } = await import("./github.ts");
const { ciIncludes, isGitlabHost, parseRemote } = await import("./gitlab.ts");
after(async () => {
  await processMerges().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const origin = join(dir, "origin.git");
const repo = join(dir, "repo");
const URL = "https://gitlab.example.com/acme/app.git";

function commit(file: string, text = "x") {
  mkdirSync(join(repo, file, ".."), { recursive: true });
  writeFileSync(join(repo, file), text);
  git(repo, "add", file);
  git(repo, "commit", "-q", "-m", `change ${file}`);
}
const calls = () =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as string[])
    : [];
const remoteHas = (branch: string) => {
  try {
    git(origin, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
    return true;
  } catch {
    return false;
  }
};

beforeEach(() => {
  for (const t of board.listTasks()) if (!t.parent_id) board.deleteTask(t.id);
  for (const p of [origin, repo, log, mrs, view, join(dir, "merge.fail")]) rmSync(p, { recursive: true, force: true });
  board.setSetting("runner", { pull_requests: "off" });
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "init", "-q", "-b", "main", repo);
  git(repo, "remote", "add", "origin", URL);
  git(repo, "config", `url.${origin}.insteadOf`, URL);
  commit("README.md", "hello");
  git(repo, "push", "-q", "origin", "main");
});

/** A task with one commit of its own on its board branch. */
function branched(file = "src/a.ts", title = "Fix totals") {
  const t = board.createTask({ title, description: "JPY rounds wrong", workdir: repo, status: "review" });
  git(repo, "switch", "-q", "-c", `board/task-${t.id}`);
  commit(file);
  git(repo, "switch", "-q", "main");
  return { t, sha: git(repo, "rev-parse", `board/task-${t.id}`) };
}

describe("which forge", () => {
  test("remote URLs in every form", () => {
    assert.deepEqual(parseRemote("https://gitlab.com/acme/app.git"), { host: "gitlab.com", path: "acme/app" });
    assert.deepEqual(parseRemote("git@gitlab.com:group/sub/app.git"), { host: "gitlab.com", path: "group/sub/app" });
    assert.deepEqual(parseRemote("ssh://git@gitlab.corp.example:2222/team/app.git"), { host: "gitlab.corp.example", path: "team/app" });
    assert.equal(parseRemote("/tmp/origin.git"), null);
    assert.equal(parseRemote("https://gitlab.com/app"), null, "a project path has a namespace");
  });

  test("GitLab hosts: gitlab.com, any host named gitlab, and those listed in BOARD_GITLAB_HOSTS", () => {
    assert.ok(isGitlabHost("gitlab.com"));
    assert.ok(isGitlabHost("gitlab.corp.example"));
    assert.ok(isGitlabHost("my-gitlab.example"));
    assert.ok(!isGitlabHost("github.com"));
    assert.ok(!isGitlabHost("notgitlabby.com"));
    assert.ok(!isGitlabHost("git.example.com"));
    assert.ok(isGitlabHost("git.example.com", { BOARD_GITLAB_HOSTS: "code.example.com, git.example.com" }));
  });

  test("a repository whose origin is on GitLab uses glab; anything else stays on GitHub", async () => {
    assert.equal((await forgeOf(repo)).name, "gitlab");
    git(repo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
    assert.equal((await forgeOf(repo)).name, "github");
    git(repo, "remote", "set-url", "origin", origin);
    assert.equal((await forgeOf(repo)).name, "github", "a local remote keeps the old behaviour");
  });
});

describe("GitLab CI files", () => {
  test("the local files .gitlab-ci.yml includes, in every form; remote ones and templates are not files here", () => {
    const yaml = [
      "include:",
      "  - local: '/ci/build.yml'",
      "  - local: ci/jobs/*.yml # every job",
      "  - '/ci/short.yml'",
      "  - remote: 'https://example.com/ci.yml'",
      "  - template: Auto-DevOps.gitlab-ci.yml",
      "  - project: acme/shared",
      "    file: /templates/x.yml",
      "stages: [test]",
    ].join("\n");
    const res = ciIncludes(yaml);
    const hit = (p: string) => res.some((re) => re.test(p));
    for (const p of ["ci/build.yml", "ci/jobs/test.yml", "ci/short.yml"]) assert.ok(hit(p), p);
    for (const p of ["ci/jobs/deep/test.yml", "src/app.yml", "ci.yml"]) assert.ok(!hit(p), p);
    assert.ok(hit("ci/build.yml") && ciIncludes("include: ci/one.yml").some((re) => re.test("ci/one.yml")), "include: path");
  });

  test(".gitlab-ci.yml and .gitlab/ are protected like GitHub workflows, on any forge", () => {
    const f = (path: string, mode = "100644") => ({ path, mode });
    assert.deepEqual(
      protectedFiles([f(".gitlab-ci.yml"), f(".gitlab/ci/x.yml"), f(".gitlab/issue_templates/bug.md"), f(".gitlab-ci.yaml"), f("src/a.ts")]),
      [".gitlab-ci.yml", ".gitlab/ci/x.yml", ".gitlab/issue_templates/bug.md", ".gitlab-ci.yaml"],
    );
    assert.deepEqual(protectedFiles([f("ci/build.yml"), f("src/a.ts")], [/^ci\/build\.yml$/]), ["ci/build.yml"]);
  });
});

describe("merge requests", () => {
  test("pushes the tree's branch, opens one merge request through the API and records it", async () => {
    const { t } = branched();
    const mr = await syncPr(t.id);
    assert.equal(mr?.url, "https://gitlab.example.com/acme/app/-/merge_requests/7");
    assert.ok(remoteHas(`board/task-${t.id}`));
    assert.equal(board.getTask(t.id).pr_url, mr?.url);
    const create = calls().find((c) => c.includes("POST"))!;
    for (const f of [`source_branch=board/task-${t.id}`, "target_branch=main", "title=Fix totals"]) assert.ok(create.includes(f), f);
    assert.ok(create.some((c) => c.startsWith("description=JPY rounds wrong")));
    assert.match(board.getTask(t.id).messages.at(-1)!.body, /^Opened merge request https:\/\/gitlab/);

    // a later sync reuses it
    git(repo, "switch", "-q", `board/task-${t.id}`);
    commit("src/more.ts");
    git(repo, "switch", "-q", "main");
    await syncPr(t.id);
    assert.equal(calls().filter((c) => c.includes("POST")).length, 1);
  });

  test("a merge request from a fork with the same branch name is never the board's", async () => {
    const { t } = branched();
    writeFileSync(
      mrs,
      JSON.stringify([
        {
          iid: 99,
          web_url: "https://gitlab.example.com/evil/app/-/merge_requests/99",
          source_project_id: 2,
          target_project_id: 1,
          target_branch: "main",
        },
      ]),
    );
    assert.equal((await syncPr(t.id))?.number, 7);
  });

  test("never pushes a branch that changes .gitlab-ci.yml or a file it includes", async () => {
    const a = branched(".gitlab-ci.yml");
    assert.equal(await syncPr(a.t.id), null);
    assert.ok(!remoteHas(`board/task-${a.t.id}`));
    assert.match(board.getTask(a.t.id).messages.at(-1)!.body, /^@human the board will not push .*\.gitlab-ci\.yml/);

    commit(".gitlab-ci.yml", "include:\n  - local: /ci/build.yml\n");
    git(repo, "push", "-q", "origin", "main");
    const b = branched("ci/build.yml");
    assert.equal(await syncPr(b.t.id), null);
    assert.match(board.getTask(b.t.id).messages.at(-1)!.body, /will not push .*ci\/build\.yml/);
    const c = branched("ci/other.yml");
    assert.ok(await syncPr(c.t.id), "a yml the pipeline does not include is pushed");
  });
});

describe("merging on GitLab", () => {
  /** What the API says about merge request 7. */
  function gitlab(sha: string, pipeline: { status: string; sha?: string } | null, extra: Record<string, unknown> = {}) {
    writeFileSync(
      view,
      JSON.stringify({
        iid: 7,
        state: "opened",
        sha,
        detailed_merge_status: "mergeable",
        has_conflicts: false,
        head_pipeline: pipeline && { id: 41, sha: pipeline.sha ?? sha, status: pipeline.status },
        ...extra,
      }),
    );
  }
  const merged = () => calls().filter((c) => c.includes("PUT"));

  test("merges the reviewed commit once its pipeline passes, and only that commit", async () => {
    board.setSetting("runner", { pull_requests: "auto" });
    const { t, sha } = branched();
    gitlab(sha, { status: "running" });
    await requestMerge(t.id, "human", { trusted: true });
    await processMerges();
    assert.equal(merged().length, 0, "not while the pipeline runs");
    assert.equal(board.getTask(t.id).merge_state, "approved");

    gitlab(sha, { status: "success" });
    await processMerges();
    const put = merged()[0];
    assert.ok(put.includes(`sha=${sha}`), "GitLab refuses if the head moved");
    assert.ok(put.includes("squash=true"));
    assert.equal(board.getTask(t.id).status, "done");
    assert.match(board.getTask(t.id).messages.at(-1)!.body, /merged https:\/\/gitlab\.example\.com/);
  });

  test("a failed pipeline sends the task back to work; a pipeline for another commit does not count", async () => {
    board.setSetting("runner", { pull_requests: "auto" });
    const { t, sha } = branched();
    gitlab(sha, { status: "success", sha: "0".repeat(40) });
    await requestMerge(t.id, "human", { trusted: true });
    // the repository has no .gitlab-ci.yml, so a missing pipeline would mean no checks: but this one is someone else's
    await processMerges();
    assert.equal(merged().length, 1, "no CI file and no pipeline for this commit: nothing to wait for");

    const b = branched("src/b.ts");
    gitlab(b.sha, { status: "failed" });
    await requestMerge(b.t.id, "human", { trusted: true });
    await processMerges();
    assert.equal(board.getTask(b.t.id).status, "todo");
    assert.match(board.getTask(b.t.id).messages.at(-1)!.body, /checks failed .*pipeline #41 \(failed\)/);
  });

  test("with a .gitlab-ci.yml, a merge waits for the pipeline to appear", async () => {
    board.setSetting("runner", { pull_requests: "auto" });
    commit(".gitlab-ci.yml", "test:\n  script: [npm test]\n");
    git(repo, "push", "-q", "origin", "main");
    const { t, sha } = branched();
    gitlab(sha, null);
    await requestMerge(t.id, "human", { trusted: true });
    await processMerges();
    assert.equal(merged().length, 0);
    assert.equal(board.getTask(t.id).merge_state, "approved");
  });

  test("what only the person can fix blocks the task: conflicts, approvals, a closed merge request", async () => {
    board.setSetting("runner", { pull_requests: "auto" });
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ has_conflicts: true, detailed_merge_status: "conflict" }, /conflicts with its base branch/],
      [{ detailed_merge_status: "not_approved" }, /cannot be merged yet: not approved/],
      [{ state: "closed" }, /merge request .* is closed/],
    ];
    for (const [extra, reason] of cases) {
      const { t, sha } = branched(`src/${Math.random().toString(36).slice(2)}.ts`);
      gitlab(sha, { status: "success" }, extra);
      await requestMerge(t.id, "human", { trusted: true });
      await processMerges();
      assert.equal(board.getTask(t.id).status, "blocked", String(reason));
      assert.match(board.getTask(t.id).messages.at(-1)!.body, reason);
      rmSync(mrs, { force: true });
    }
    assert.equal(merged().length, 0);
  });
});

test("no agent gets glab, on any engine", async () => {
  const runner = await import("./runner.ts");
  const agent = { permission_mode: "acceptEdits", allowed_tools: ["Bash"] };
  assert.ok(runner.copilotPermissions(agent).deny.includes("shell(glab:*)"));
  assert.ok(runner.cursorConfig(agent, "/t", "/l").permissions.deny.includes("Shell(glab)"));
  const bash = runner.opencodePermission(agent, "/t", "/l").bash as Record<string, string>;
  assert.equal(bash["glab *"], "deny");
  assert.match(runner.geminiPolicy({ allowed_tools: ["Bash"] }, "/t", "/l"), /"gh","glab"/);
});
