import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { allowedHosts, hostOf, isAllowed, isRemoteHost, sessionCookie } from "./hosts.ts";

describe("allowed hosts", () => {
  test("BOARD_ALLOWED_HOSTS lists exact names; localhost is always allowed and never 'remote'", () => {
    const list = allowedHosts({ BOARD_ALLOWED_HOSTS: " Board.Example.ts.net , mac.local., localhost" });
    assert.deepEqual(list, ["board.example.ts.net", "mac.local"]);
    assert.ok(isAllowed("localhost", list) && isAllowed("127.0.0.1", list) && isAllowed("[::1]", list));
    assert.ok(isAllowed("board.example.ts.net", list));
    assert.ok(!isAllowed("evil.example.ts.net", list), "no patterns: a sibling name is not in");
    assert.ok(!isAllowed("example.ts.net", list));
    assert.ok(isRemoteHost("mac.local", list) && !isRemoteHost("localhost", list));
    assert.deepEqual(allowedHosts({}), []);
  });

  test("anything but a plain name is a mistake that stops the server, not a wildcard", () => {
    for (const bad of ["*", "*.ts.net", "https://board.example", "board.example:443", "board.example/x", "a..b", "-a.b"]) {
      assert.throws(() => allowedHosts({ BOARD_ALLOWED_HOSTS: bad }), /not a host name/, bad);
    }
  });

  test("the Host header's name, without port, case or trailing dot", () => {
    assert.equal(hostOf("Board.Example.ts.net:443"), "board.example.ts.net");
    assert.equal(hostOf("localhost."), "localhost");
    assert.equal(hostOf("[::1]:7777"), "[::1]");
    assert.equal(hostOf(undefined), "");
  });

  test("the cookie is Secure through a remote name, as it is only reached over HTTPS", () => {
    assert.equal(sessionCookie("c", "t", false), "c=t; Path=/; HttpOnly; SameSite=Strict");
    assert.equal(sessionCookie("c", "t", true), "c=t; Path=/; HttpOnly; SameSite=Strict; Secure");
  });
});

describe("the server", () => {
  const dir = mkdtempSync(join(tmpdir(), "goatboard-hosts-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  let server: ChildProcess;
  let token = "";

  before(async () => {
    server = spawn(process.execPath, [join(import.meta.dirname, "server.ts")], {
      env: {
        ...process.env,
        PORT: String(port),
        BOARD_DB: join(dir, "board.db"),
        BOARD_TOKEN_FILE: join(dir, "board.token"),
        BOARD_AGENTS_DIR: join(dir, "agents"),
        BOARD_ALLOWED_HOSTS: "board.example.ts.net",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise<void>((ok, fail) => {
      let out = "";
      server.stdout?.on("data", (d) => {
        out += d;
        if (out.includes("Also answering to")) ok();
      });
      server.on("exit", (code) => fail(new Error(`server exited ${code}: ${out}`)));
    });
    token = readFileSync(join(dir, "board.token"), "utf8").trim();
  });
  after(() => {
    server?.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A request with any Host header (fetch does not let a test set one). */
  const ask = (path: string, headers: Record<string, string>, method = "GET", body?: string) =>
    new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((ok, fail) => {
      const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
        let b = "";
        res.on("data", (d) => {
          b += d;
        });
        res.on("end", () => ok({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
      });
      req.on("error", fail);
      req.end(body);
    });

  test("answers localhost and the listed name, and nothing else", async () => {
    const auth = { authorization: `Bearer ${token}` };
    assert.equal((await ask("/api/tasks", { ...auth, host: `localhost:${port}` })).status, 200);
    assert.equal((await ask("/api/tasks", { ...auth, host: "board.example.ts.net" })).status, 200);
    const evil = await ask("/api/tasks", { ...auth, host: "attacker.example" });
    assert.equal(evil.status, 403);
    assert.equal(evil.body, "forbidden host");
  });

  test("the listed name still needs the token", async () => {
    assert.equal((await ask("/api/tasks", { host: "board.example.ts.net" })).status, 401);
  });

  test("a write from a page on the listed name is accepted; from another site it is not", async () => {
    const body = JSON.stringify({ token });
    const json = { "content-type": "application/json", host: "board.example.ts.net" };
    const ok = await ask("/api/session", { ...json, origin: "https://board.example.ts.net" }, "POST", body);
    assert.equal(ok.status, 200);
    assert.match(String(ok.headers["set-cookie"]), /HttpOnly; SameSite=Strict; Secure/);
    const local = await ask("/api/session", { "content-type": "application/json", host: `localhost:${port}` }, "POST", body);
    assert.doesNotMatch(String(local.headers["set-cookie"]), /Secure/, "plain http on localhost keeps working");
    const cross = await ask("/api/session", { ...json, origin: "https://attacker.example" }, "POST", body);
    assert.equal(cross.status, 403);
  });
});
