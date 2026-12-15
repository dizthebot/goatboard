import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Who may use the board. Listening on 127.0.0.1 keeps other machines out, but not other accounts on
 * this one, so every request must carry a secret:
 * - the board token, kept in a file only its owner can read: the person (UI, CLI, their own Claude
 *   Code session);
 * - a run token, made for one agent run and forgotten when it ends: that agent, on /mcp only.
 */

const ROOT = resolve(import.meta.dirname, "..");
export const TOKEN_FILE = process.env.BOARD_TOKEN_FILE ?? join(ROOT, "board.token");
/** The cookie the UI keeps the board token in. */
export const COOKIE = "board_session";

const digest = (s: string) => createHash("sha256").update(s).digest();
/** Compares secrets in constant time. */
export const sameSecret = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

const newSecret = () => randomBytes(32).toString("base64url");

/** Reads the board token, creating the file (mode 0600) the first time. */
export function loadBoardToken(file = TOKEN_FILE): string {
  if (process.env.BOARD_TOKEN) return process.env.BOARD_TOKEN;
  if (existsSync(file)) {
    // a token others can read is no secret: tighten the file if someone loosened it
    try {
      chmodSync(file, 0o600);
    } catch {}
    const token = readFileSync(file, "utf8").trim();
    if (token.length >= 32) return token;
  }
  const token = newSecret();
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return token;
}

export interface RunIdentity {
  agent: string;
  role: string;
  run_id: number;
}

const runTokens = new Map<string, RunIdentity>();

/** A token that lets one run act as its agent on /mcp, until revoked. */
export function issueRunToken(id: RunIdentity): string {
  const token = newSecret();
  runTokens.set(token, id);
  return token;
}

export function revokeRunToken(token: string) {
  runTokens.delete(token);
}

export type Caller = { kind: "owner" } | ({ kind: "run" } & RunIdentity);

/** Who a secret belongs to, or null. Run tokens are looked up by value: they are random and short-lived. */
export function identify(secret: string | undefined, boardToken: string): Caller | null {
  if (!secret) return null;
  if (sameSecret(secret, boardToken)) return { kind: "owner" };
  const run = runTokens.get(secret);
  return run ? { kind: "run", ...run } : null;
}

/** The secret a request carries: `Authorization: Bearer …`, or the UI's cookie. */
export function secretOf(headers: Headers): string | undefined {
  const auth = headers.get("authorization");
  if (auth?.startsWith("Bearer ")) return auth.slice(7).trim();
  for (const part of (headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k !== COOKIE) continue;
    try {
      return decodeURIComponent(v.join("="));
    } catch {
      return undefined; // a malformed cookie is no credential: 401, not a server error
    }
  }
  return undefined;
}
