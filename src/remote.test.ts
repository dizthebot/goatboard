import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

// db.ts opens its database on import. Nothing here leaves this machine: `ssh` is a script on PATH that runs the
// command git gives it locally, so "the server" is a bare repository in a temporary folder.
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
const dir = mkdtempSync(join(tmpdir(), "goatboard-remote-"));
process.env.BOARD_DB = join(dir, "board.db");
process.env.BOARD_MIRRORS_DIR = join(dir, "mirrors");
process.env.BOARD_SSH_HOSTS = "build.example, other.example";
const agentsDir = join(dir, "agents");
mkdirSync(agentsDir);
process.env.BOARD_AGENTS_DIR = agentsDir;
writeFileSync(join(agentsDir, "dev.md"), "---\nname: dev\nrole: dev\npicks: todo\n---\nWork.\n");
const bin = join(dir, "bin");
mkdirSync(bin);
const sshLog = join(dir, "ssh.log");
writeFileSync(
  join(bin, "ssh"),
  `#!/bin/sh
# fake ssh: log the arguments, then run the remote command (the last argument) here
echo "$@" >> ${JSON.stringify(sshLog)}
for last; do :; done
exec sh -c "$last"
`,
);
// a fake claude: says it is done, touches nothing
writeFileSync(join(bin, "claude"), `#!/bin/sh\necho '{"type":"result","subtype":"success","total_cost_usd":0,"num_turns":1,"result":"ok"}'\n`);
for (const f of ["ssh", "claude"]) chmodSync(join(bin, f), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;
for (const k of ["AUTHOR", "COMMITTER"]) {
  process.env[`GIT_${k}_NAME`] = "test";
  process.env[`GIT_${k}_EMAIL`] = "test@example.invalid";
}

const board = await import("./db.ts");
const runner = await import("./runner.ts");
const { forgeOf, requestMerge, syncPr, worktreeOf } = await import("./github.ts");
const { taskDiff } = await import("./diff.ts");
const remote = await import("./remote.ts");
after(async () => {
  runner.setSettings({ enabled: false });
  await remote.mirrorsSettled();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();

// "the server": a bare repository at an absolute path, with one commit on main; its name is unique to this test run,
// as the runner's worktrees folder is shared
const name = `remote-test-${process.pid}`;
const server = join(dir, "srv", `${name}.git`);
mkdirSync(join(dir, "srv"));
git(dir, "init", "-q", "--bare", "-b", "main", server);
const seed = join(dir, "seed");
git(dir, "init", "-q", "-b", "main", seed);
writeFileSync(join(seed, "README.md"), "hello");
git(seed, "add", ".");
git(seed, "commit", "-q", "-m", "init");
git(seed, "push", "-q", server, "main");
const URL = `ssh://deploy@build.example${server}`;

describe("ssh:// workdirs", () => {
  test("parsed strictly: a host, an absolute path, nothing that ssh could read as an option", () => {
    assert.deepEqual(remote.parseSsh("ssh://deploy@Build.Example:2222/srv/app.git/"), {
      user: "deploy",
      host: "build.example",
      port: 2222,
      path: "/srv/app.git",
    });
    assert.deepEqual(remote.parseSsh("ssh://build.example/srv/my%20app"), {
      user: undefined,
      host: "build.example",
      port: undefined,
      path: "/srv/my app",
    });
    for (const bad of [
      "ssh://-oProxyCommand=touch%20x/srv/app",
      "ssh://-oProxyCommand=x@build.example/srv/app",
      "ssh://build.example",
      "ssh://build.example/",
      "ssh://build.example/srv/../etc",
      "ssh://build.example:0/srv/app",
      "ssh://build.example:99999/srv/app",
      "ssh://build.example/srv/a%0Ab",
      "git@build.example:srv/app",
      "/srv/app",
    ])
      assert.equal(remote.parseSsh(bad), null, bad);
  });

  test("only hosts in BOARD_SSH_HOSTS; each one's mirror is named after the repository", () => {
    assert.throws(() => remote.sshTarget("ssh://evil.example/srv/app"), /not in BOARD_SSH_HOSTS/);
    assert.throws(() => remote.localPath("ssh://evil.example/srv/app"), /not in BOARD_SSH_HOSTS/);
    assert.equal(remote.localPath("ssh://build.example:2222/srv/app"), join(dir, "mirrors", "build.example-2222", "srv", "app"));
    assert.ok(remote.isMirror(remote.localPath(URL)));
    assert.ok(!remote.isMirror(seed));
    assert.equal(remote.localPath("~/code/app").endsWith("/code/app"), true, "local folders as before");
  });

  test("the clone happens in the background, once, over ssh that never prompts", async () => {
    assert.throws(() => remote.ensureMirror(URL), remote.MirrorPending);
    assert.throws(() => remote.ensureMirror(URL), remote.MirrorPending, "still cloning: no second clone");
    await remote.mirrorsSettled();
    const mirror = remote.ensureMirror(URL);
    assert.equal(git(mirror, "config", "--get", "remote.origin.url"), URL);
    assert.equal(git(mirror, "config", "--get", "core.sshCommand"), remote.SSH_COMMAND);
    const calls = readFileSync(sshLog, "utf8").trim().split("\n");
    assert.equal(calls.length, 1);
    assert.match(calls[0], /-o BatchMode=yes -o ConnectTimeout=15 .*deploy@build\.example git-upload-pack/);
  });

  test("a clone that fails says why once, then is tried again", async () => {
    const missing = "ssh://other.example/srv/nothing-here.git";
    assert.throws(() => remote.ensureMirror(missing), remote.MirrorPending);
    await remote.mirrorsSettled();
    assert.throws(() => remote.ensureMirror(missing), /could not clone ssh:\/\/other\.example\/srv\/nothing-here\.git/);
    assert.throws(() => remote.ensureMirror(missing), remote.MirrorPending, "a new attempt");
    await remote.mirrorsSettled();
    assert.ok(!existsSync(join(dir, "mirrors", "other.example", "srv", "nothing-here.git")), "no half clone left behind");
  });
});

describe("a task on a server", () => {
  test("waits for its clone without losing an attempt, then runs in a worktree of it", async () => {
    const url = `ssh://build.example${join(dir, "srv", `${name}.git`)}`.replace(name, `${name}-b`);
    git(dir, "clone", "-q", "--bare", server, join(dir, "srv", `${name}-b.git`));
    const t = board.createTask({ title: "Fix on the server", status: "todo", assignee: "dev", workdir: url });
    runner.setSettings({ enabled: true, daily_budget_usd: 1000 });
    runner.getAgents();
    try {
      runner.tick();
      let task = board.getTask(t.id);
      assert.equal(task.status, "todo");
      assert.equal(task.attempts, 0);
      assert.match(task.messages.at(-1)!.body, /cloning ssh:\/\/build\.example.*the task starts once the clone is done/);
      runner.tick();
      assert.equal(board.getTask(t.id).messages.filter((m) => m.body.startsWith("cloning")).length, 1, "said once");

      await remote.mirrorsSettled();
      runner.tick();
      const [run] = runner.liveRuns();
      assert.ok(run, "the run started");
      assert.equal(run.workdir, worktreeOf(board.getTask(t.id)));
      assert.equal(git(run.workdir!, "rev-parse", "--abbrev-ref", "HEAD"), `board/task-${t.id}`);
      for (let i = 0; i < 100 && runner.liveRuns().length; i++) await new Promise((r) => setTimeout(r, 50));
      task = board.getTask(t.id);
      assert.ok(task.messages.length > 0);
    } finally {
      runner.setSettings({ enabled: false });
    }
  });

  test("its branch goes back to the server, never as a pull request, and it is merged there, not by the board", async () => {
    const mirror = remote.ensureMirror(URL);
    const t = board.createTask({ title: "Tune cache", workdir: URL, status: "review" });
    const branch = `board/task-${t.id}`;
    git(mirror, "switch", "-q", "-c", branch);
    writeFileSync(join(mirror, "cache.conf"), "ttl=60");
    git(mirror, "add", ".");
    git(mirror, "commit", "-q", "-m", "tune cache");
    git(mirror, "switch", "-q", "main");

    assert.equal((await forgeOf(mirror)).name, "server");
    board.setSetting("runner", { pull_requests: "open" });
    assert.equal(await syncPr(t.id), null);
    assert.equal(git(server, "rev-parse", branch), git(mirror, "rev-parse", branch), "on the server");
    assert.equal(board.getTask(t.id).pr_url, null);
    assert.match(board.getTask(t.id).messages.at(-1)!.body, new RegExp(`^Pushed ${branch} to ssh://deploy@build\\.example.*merge it on the server`));
    await syncPr(t.id);
    assert.equal(board.getTask(t.id).messages.filter((m) => m.body.startsWith("Pushed")).length, 1, "said once");

    // what the board shows comes from the clone
    const diff = await taskDiff(t.id);
    assert.deepEqual(
      diff!.files.map((f) => f.path),
      ["cache.conf"],
    );

    board.setSetting("runner", { pull_requests: "auto" });
    await assert.rejects(requestMerge(t.id, "human", { trusted: true }), /merging needs a repository on GitHub or GitLab/);
    board.setSetting("runner", { pull_requests: "off" });
  });

  test("CI files are still never pushed", async () => {
    const mirror = remote.ensureMirror(URL);
    const t = board.createTask({ title: "Pipeline", workdir: URL, status: "review" });
    git(mirror, "switch", "-q", "-c", `board/task-${t.id}`);
    mkdirSync(join(mirror, ".github", "workflows"), { recursive: true });
    writeFileSync(join(mirror, ".github", "workflows", "ci.yml"), "on: push");
    git(mirror, "add", ".");
    git(mirror, "commit", "-q", "-m", "ci");
    git(mirror, "switch", "-q", "main");
    board.setSetting("runner", { pull_requests: "open" });
    assert.equal(await syncPr(t.id), null);
    assert.throws(() => git(server, "rev-parse", "--verify", "--quiet", `refs/heads/board/task-${t.id}`));
    assert.match(board.getTask(t.id).messages.at(-1)!.body, /will not push/);
    board.setSetting("runner", { pull_requests: "off" });
  });
});
