# Security policy

GoatBoard starts processes on your machine (`claude -p` and `codex exec`
runs in git worktrees), so security reports are taken seriously.

## Supported versions

Only the latest commit on `main` receives fixes.

## Reporting a vulnerability

Please do not open a public issue. Report it privately through GitHub:
[Report a vulnerability](https://github.com/pedrooot/goatboard/security/advisories/new).

Include what you found, how to reproduce it and the impact you expect. You
should get a first answer within a week.

Examples of what counts:

- A web page or another local process driving the API without being allowed
  to (the server only accepts `127.0.0.1` and local-origin JSON writes)
- An agent escaping the permission mode or tools it was given
- A way around the budget, run limits or the pause switch

How the board protects your machine is described in
[docs/security.mdx](docs/security.mdx).
