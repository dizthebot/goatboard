import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { COOKIE, identify, issueRunToken, loadBoardToken, revokeRunToken, secretOf } from "./auth.ts";

const dir = mkdtempSync(join(tmpdir(), "agent-board-auth-"));
after(() => rmSync(dir, { recursive: true, force: true }));

describe("board token", () => {
  test("is created once, only readable by its owner, and kept across restarts", () => {
    const file = join(dir, "board.token");
    const token = loadBoardToken(file);
    assert.ok(token.length >= 40);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(loadBoardToken(file), token);
  });

  test("a loosened file is tightened again", () => {
    const file = join(dir, "loose.token");
    writeFileSync(file, `${"x".repeat(43)}\n`, { mode: 0o644 });
    assert.equal(loadBoardToken(file), "x".repeat(43));
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });

  test("a file too short to be a secret is replaced", () => {
    const file = join(dir, "short.token");
    writeFileSync(file, "abc\n");
    const token = loadBoardToken(file);
    assert.notEqual(token, "abc");
    assert.equal(readFileSync(file, "utf8").trim(), token);
  });
});

describe("identify", () => {
  const board = "b".repeat(43);

  test("the board token is the owner; anything else is nobody", () => {
    assert.deepEqual(identify(board, board), { kind: "owner" });
    assert.equal(identify(undefined, board), null);
    assert.equal(identify("", board), null);
    assert.equal(identify("wrong", board), null);
  });

  test("a run token is its agent until it is revoked", () => {
    const token = issueRunToken({ agent: "dev", role: "dev", run_id: 7 });
    assert.deepEqual(identify(token, board), { kind: "run", agent: "dev", role: "dev", run_id: 7 });
    revokeRunToken(token);
    assert.equal(identify(token, board), null);
  });

  test("reads the bearer header or the UI's cookie", () => {
    assert.equal(secretOf(new Headers({ authorization: "Bearer abc" })), "abc");
    assert.equal(secretOf(new Headers({ cookie: `theme=dark; ${COOKIE}=xyz` })), "xyz");
    assert.equal(secretOf(new Headers({ authorization: "Basic abc" })), undefined);
    assert.equal(secretOf(new Headers()), undefined);
  });
});
