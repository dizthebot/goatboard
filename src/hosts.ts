/**
 * Which names the board answers to. It listens on 127.0.0.1 only, and answers only requests addressed to localhost:
 * a web page you visit cannot reach it through a name it controls (DNS rebinding). To open the board from another
 * device, put something on this machine in front of it (an SSH tunnel, `tailscale serve`, a reverse proxy) and list
 * the name that proxy is reached at in BOARD_ALLOWED_HOSTS. The board still listens on 127.0.0.1 only, every request
 * still needs the board token, and a name is never matched by pattern.
 */

export const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** A DNS name or IPv4 address, lower case, without scheme, port, path or wildcard. */
const NAME = /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))*$/;

/**
 * The names in BOARD_ALLOWED_HOSTS (comma-separated). Anything that is not a plain host name, such as `*`, a URL or
 * a name with a port, is refused: it is a mistake that must not quietly let every name in.
 */
export function allowedHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  const names = (env.BOARD_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase().replace(/\.$/, ""))
    .filter(Boolean);
  const bad = names.filter((n) => !NAME.test(n));
  if (bad.length) throw new Error(`BOARD_ALLOWED_HOSTS: not a host name: ${bad.join(", ")} (list names, such as board.example.ts.net)`);
  return names.filter((n) => !LOCAL_HOSTS.includes(n));
}

/** The host name of a Host header, lower case, without its port or a trailing dot. */
export function hostOf(header: string | undefined): string {
  const h = (header ?? "").trim().toLowerCase();
  const name = h.startsWith("[") ? h.slice(0, h.indexOf("]") + 1) : h.replace(/:\d+$/, "");
  return name.replace(/\.$/, "");
}

/** Whether a request addressed to `host` (a Host header or an Origin's host name) is for this board. */
export const isAllowed = (host: string, allowed: string[]) => LOCAL_HOSTS.includes(host) || allowed.includes(host);

/** Whether `host` is one of the names the person added, rather than this machine's own. */
export const isRemoteHost = (host: string, allowed: string[]) => !LOCAL_HOSTS.includes(host) && allowed.includes(host);

/** The UI's sign-in cookie. Through a name of its own the board is reached over HTTPS only, so the cookie says so. */
export function sessionCookie(name: string, value: string, remote: boolean): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict${remote ? "; Secure" : ""}`;
}
