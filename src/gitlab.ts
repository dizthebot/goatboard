/**
 * GitLab for the board's branches: the same pushes, merge requests and merges as on GitHub (see github.ts), through
 * `glab api` with the credentials of the person running the board. Agents never get glab, like they never get gh.
 */

/** Runs a command for the board and returns its stdout; throws a CommandError (github.ts) when it fails. */
export type Run = (bin: string, args: string[], cwd: string) => Promise<string>;

export interface Remote {
  host: string;
  /** The project's full path, such as group/subgroup/app. */
  path: string;
}

/** The host and project path of a git remote URL: https://, ssh://, or scp-like git@host:group/app.git. */
export function parseRemote(url: string): Remote | null {
  const u = url.trim();
  let host = "";
  let path = "";
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(u);
  if (/^[a-z+]+:\/\//i.test(u)) {
    try {
      const p = new URL(u);
      host = p.hostname;
      path = decodeURIComponent(p.pathname);
    } catch {
      return null;
    }
  } else if (scp) {
    host = scp[1];
    path = scp[2];
  } else return null;
  path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  if (!host || !path.includes("/")) return null;
  return { host: host.toLowerCase(), path };
}

/** Whether a remote host is a GitLab: gitlab.com, a host with "gitlab" in its name, or one in BOARD_GITLAB_HOSTS. */
export function isGitlabHost(host: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const h = host.toLowerCase();
  const extra = (env.BOARD_GITLAB_HOSTS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return h === "gitlab.com" || /(^|[.-])gitlab([.-]|$)/.test(h) || extra.includes(h);
}

/**
 * Files a GitLab pipeline reads from the branch it runs on: `.gitlab-ci.yml`, anything under `.gitlab/`, and the
 * local files the base branch's `.gitlab-ci.yml` includes. A pipeline on a pushed branch runs with the project's CI
 * variables, so a branch that changes them is never pushed by the board.
 */
export function ciIncludes(ciYaml: string): RegExp[] {
  const found: RegExp[] = [];
  const add = (p: string) => {
    const rel = p
      .trim()
      .replace(/^['"]|['"]$/g, "")
      .replace(/^\/+/, "");
    if (!rel || /^[a-z]+:\/\//i.test(rel) || rel.includes("$")) return;
    // a glob such as ci/*.yml: * stays within a folder, ** crosses folders
    const re = rel
      .split("**")
      .map((part) =>
        part
          .split("*")
          .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
          .join("[^/]*"),
      )
      .join(".*");
    found.push(new RegExp(`^${re}$`, "i"));
  };
  // `local: path`, and the short forms `include: path` and `- path` with a .yml/.yaml path that is not a URL
  for (const m of ciYaml.matchAll(/^\s*(?:-\s*)?local:\s*(\S.*?)\s*(?:#.*)?$/gm)) add(m[1]);
  for (const m of ciYaml.matchAll(/^\s*(?:include:|-)\s*(['"]?[^\s'"#:]+\.ya?ml['"]?)\s*(?:#.*)?$/gm)) add(m[1]);
  return found;
}

/** The CI files of every forge: a repository may be mirrored on both, so both are protected whatever the remote. */
export const CI_FILES = [/^\.github\/(workflows|actions)(\/|$)/i, /^\.gitlab-ci\.ya?ml$/i, /^\.gitlab(\/|$)/i];

export interface MergeRequest {
  number: number;
  url: string;
}

/** A merge request as the board needs it to decide on a merge. */
export interface MrView {
  head: string;
  state: "open" | "closed" | "merged";
  /** conflicts, or a status the board can only report; undefined when GitLab says it can be merged (or will be, with CI) */
  blocked?: string;
  conflict: boolean;
  /** GitLab is still working out whether it can be merged */
  unknown: boolean;
}

const enc = (path: string) => encodeURIComponent(path);

/** detailed_merge_status values that mean "wait", and those the board's own checks of the pipeline cover. */
const WAITING = new Set(["checking", "unchecked", "preparing", "approvals_syncing"]);
const CI = new Set(["mergeable", "ci_must_pass", "ci_still_running"]);

export function gitlabForge(run: Run, remote: Remote) {
  const api = (repo: string, args: string[]) => run("glab", ["api", "--hostname", remote.host, ...args], repo);
  const project = `projects/${enc(remote.path)}`;
  return {
    name: "gitlab" as const,
    noun: "merge request",

    async baseBranch(repo: string): Promise<string> {
      const p = JSON.parse(await api(repo, [project])) as { default_branch?: string };
      if (!p.default_branch) throw new Error(`glab api: ${remote.path} has no default branch`);
      return p.default_branch;
    },

    /** The open merge request of a board branch into the base, from the project itself, never from a fork. */
    async find(repo: string, branch: string, base?: string): Promise<MergeRequest | null> {
      const q = new URLSearchParams({ state: "opened", source_branch: branch, per_page: "20" });
      if (base) q.set("target_branch", base);
      const list = JSON.parse((await api(repo, [`${project}/merge_requests?${q}`])) || "[]") as {
        iid: number;
        web_url: string;
        source_project_id: number;
        target_project_id: number;
        target_branch: string;
      }[];
      const mr = list.find((m) => m.source_project_id === m.target_project_id && (!base || m.target_branch === base));
      return mr ? { number: mr.iid, url: mr.web_url } : null;
    },

    async create(repo: string, branch: string, base: string, title: string, body: string): Promise<MergeRequest> {
      const fields = { source_branch: branch, target_branch: base, title, description: body };
      const args = ["--method", "POST", `${project}/merge_requests`, ...Object.entries(fields).flatMap(([k, v]) => ["-f", `${k}=${v}`])];
      const mr = JSON.parse(await api(repo, args)) as { iid: number; web_url: string };
      return { number: mr.iid, url: mr.web_url };
    },

    async view(repo: string, n: number): Promise<MrView> {
      const mr = JSON.parse(await api(repo, [`${project}/merge_requests/${n}`])) as {
        state: string;
        sha: string;
        detailed_merge_status?: string;
        has_conflicts?: boolean;
      };
      const status = mr.detailed_merge_status ?? "unchecked";
      const conflict = !!mr.has_conflicts || status === "conflict" || status === "need_rebase";
      return {
        head: mr.sha,
        state: mr.state === "opened" ? "open" : mr.state === "merged" ? "merged" : "closed",
        conflict,
        unknown: WAITING.has(status),
        blocked: conflict || WAITING.has(status) || CI.has(status) ? undefined : status.replace(/_/g, " "),
      };
    },

    /**
     * The merge request's pipeline, as GitHub-like checks. No pipeline yet for the reviewed commit counts as pending
     * when the commit has a .gitlab-ci.yml (GitLab creates it a moment after the push), and as no checks otherwise.
     */
    async checks(repo: string, n: number, sha: string, hasCi: boolean): Promise<{ name: string; bucket: string }[]> {
      const mr = JSON.parse(await api(repo, [`${project}/merge_requests/${n}`])) as {
        head_pipeline?: { id: number; sha: string; status: string } | null;
      };
      const p = mr.head_pipeline;
      if (!p || p.sha !== sha) return hasCi ? [{ name: "pipeline", bucket: "pending" }] : [];
      const bucket =
        p.status === "success"
          ? "pass"
          : p.status === "failed"
            ? "fail"
            : p.status === "canceled"
              ? "cancel"
              : p.status === "skipped"
                ? "skipping"
                : "pending";
      return [{ name: `pipeline #${p.id} (${p.status})`, bucket }];
    },

    /** Squash-merges the merge request only if its head is still the reviewed commit (GitLab's `sha` check). */
    async merge(repo: string, n: number, sha: string): Promise<void> {
      await api(repo, ["--method", "PUT", `${project}/merge_requests/${n}/merge`, "-f", "squash=true", "-f", `sha=${sha}`]);
    },
  };
}
