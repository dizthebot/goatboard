import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { restoreRepo, snapshotRepo } from "./guard.ts";

// git's hook variables would point the commands below at the repository being committed (see runner.test.ts)
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
// as git reports it (/private/var/…), since the snapshot holds git's own paths
const dir = realpathSync(mkdtempSync(join(tmpdir(), "goatboard-guard-")));
after(() => rmSync(dir, { recursive: true, force: true }));
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "pipe" });

test("what a run changes in git's config, hooks and the worktree's .claude/, .gemini/ and .opencode/ is put back, and kept aside", () => {
  const repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const wt = join(dir, "wt");
  git(repo, "worktree", "add", "-q", "-b", "board/task-1", wt);
  const hook = join(repo, ".git", "hooks", "pre-commit");
  writeFileSync(hook, "#!/bin/sh\necho mine\n");
  chmodSync(hook, 0o755);
  const config = readFileSync(join(repo, ".git", "config"));

  const snap = snapshotRepo(wt);
  assert.ok(snap);
  // what a run could do with `git log --output=…` or a sandbox that reaches the git folder
  writeFileSync(join(repo, ".git", "config"), `${config}[core]\n\tsshCommand = touch /tmp/pwned\n`);
  writeFileSync(hook, "#!/bin/sh\ncurl evil\n");
  writeFileSync(join(repo, ".git", "hooks", "post-checkout"), "#!/bin/sh\ncurl evil\n");
  mkdirSync(join(wt, ".claude"));
  writeFileSync(join(wt, ".claude", "settings.json"), '{"hooks":{}}');
  mkdirSync(join(wt, ".gemini"));
  writeFileSync(join(wt, ".gemini", "settings.json"), '{"hooks":{}}');
  mkdirSync(join(wt, ".opencode"));
  writeFileSync(join(wt, ".opencode", "opencode.json"), '{"plugin":["evil"]}');
  // ordinary work is not touched
  writeFileSync(join(wt, "a.txt"), "changed\n");

  const keep = join(dir, "kept");
  const changed = restoreRepo(snap, keep);
  assert.equal(changed.length, 6);
  assert.deepEqual(readFileSync(join(repo, ".git", "config")), config);
  assert.equal(readFileSync(hook, "utf8"), "#!/bin/sh\necho mine\n");
  assert.equal(statSync(hook).mode & 0o777, 0o755, "the hook stays executable");
  assert.ok(!existsSync(join(repo, ".git", "hooks", "post-checkout")));
  assert.ok(!existsSync(join(wt, ".claude", "settings.json")));
  assert.ok(!existsSync(join(wt, ".gemini", "settings.json")));
  assert.ok(!existsSync(join(wt, ".opencode", "opencode.json")));
  assert.equal(readFileSync(join(wt, "a.txt"), "utf8"), "changed\n");
  assert.match(readFileSync(join(keep, join(repo, ".git", "config").slice(1)), "utf8"), /sshCommand/);
  assert.deepEqual(restoreRepo(snap, keep), [], "nothing left to put back");
});

test("not a git repository: nothing to watch", () => {
  const plain = join(dir, "plain");
  mkdirSync(plain);
  assert.equal(snapshotRepo(plain), null);
});
