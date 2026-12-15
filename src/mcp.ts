import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { AGENTS_DIR, type AgentState, agentSummaries, loadAgents } from "./agents.ts";
import type { Caller } from "./auth.ts";
import * as board from "./db.ts";
import { FORMATS, findingMetrics, importFindings, listFindings, SEVERITIES } from "./findings.ts";
import { approve, checkReviewed } from "./gate.ts";
import { CommandError, checkMergeRequest, requestMerge } from "./github.ts";

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] });
/** The board's own refusals, and git's, are told to the agent; anything else stays in the server's log. */
const fail = (e: unknown) => {
  const known = e instanceof board.BoardError || e instanceof CommandError;
  if (!known) console.error("[mcp]", e);
  return {
    isError: true,
    content: [{ type: "text" as const, text: known ? (e as Error).message : "internal error: the person can see it in the board's log" }],
  };
};
const wrap =
  <A>(fn: (a: A) => unknown) =>
  async (a: A) => {
    try {
      return ok(await fn(a));
    } catch (e) {
      return fail(e);
    }
  };

const status = z.enum(board.STATUSES);
const type = z.enum(board.TASK_TYPES);

/** Whether an agent may approve work: only agents that take it from the Review column. */
const isReviewer = (agent: string) => loadAgents(AGENTS_DIR).some((a) => a.name === agent && a.picks === "review");
/** Whether an agent may ask for merges: `can_merge: true` in its agent file. */
const canMerge = (agent: string) => loadAgents(AGENTS_DIR).some((a) => a.name === agent && a.can_merge);
/** Whether an agent may import scanner reports: `can_import_findings: true` in its agent file. */
const canImportFindings = (agent: string) => loadAgents(AGENTS_DIR).some((a) => a.name === agent && a.can_import_findings);
/** The most new tasks one import by an agent may create, so a run cannot flood the board. */
export const AGENT_IMPORT_LIMIT = 50;

interface ImportArgs {
  report: string;
  task_id?: number;
  format?: (typeof FORMATS)[number];
  min_severity?: (typeof SEVERITIES)[number];
  limit?: number;
  workdir?: string;
}

/**
 * import_findings. An agent run imports a report about the task it has claimed: the findings are for that task's
 * working directory, wait in Backlog, are capped at AGENT_IMPORT_LIMIT, and never verify a fix (see ImportOptions.verify).
 * The person may name any folder, like the CLI.
 */
export function importAsCaller(a: ImportArgs, agent: string, trusted: boolean) {
  if (trusted) {
    const workdir = a.workdir ?? (a.task_id != null ? board.getTask(a.task_id).workdir : null);
    return importFindings({ report: a.report, format: a.format, min_severity: a.min_severity, limit: a.limit, workdir }, agent);
  }
  if (!canImportFindings(agent))
    throw new board.BoardError(`${agent} may not import findings: the person can set can_import_findings: true in its agent file`, 403);
  if (a.workdir != null) throw new board.BoardError("agents import for the task they work on: pass task_id, not workdir", 403);
  if (a.task_id == null) throw new board.BoardError("task_id is required: the task you claimed and scanned the code of");
  const task = board.getTask(a.task_id);
  if (task.claimed_by !== agent) throw new board.BoardError(`claim task ${task.id} first: you import findings for a task you work on`, 403);
  if (!task.workdir) throw new board.BoardError(`task ${task.id} has no working directory to import findings for`);
  const limit = Math.min(a.limit ?? AGENT_IMPORT_LIMIT, AGENT_IMPORT_LIMIT);
  const res = importFindings(
    { report: a.report, format: a.format, min_severity: a.min_severity, limit, workdir: task.workdir, status: "backlog", verify: false },
    agent,
  );
  const ids = (xs: number[]) => xs.map((x) => `#${x}`).join(", ");
  const parts = [
    `${res.total} reported`,
    res.created.length && `new: ${ids(res.created)}`,
    res.reopened.length && `reopened: ${ids(res.reopened)}`,
    res.over_limit && `${res.over_limit} over the limit, not imported`,
    res.muted && `${res.muted} muted in the scanner`,
  ].filter(Boolean);
  board.addMessage(task.id, agent, `Imported a ${res.format} report: ${parts.join("; ")}. New findings wait in Backlog.`);
  return res;
}

/**
 * What an agent run may do to a task's status, on top of the board's own rules:
 * - a task another agent has claimed is theirs until they let it go;
 * - Backlog is the person's: only they move a task out of it (findings wait there for their triage);
 * - only a reviewer may mark a task done, and only one it claimed in review, so work cannot skip review.
 * The person, through the UI, the CLI or their own Claude Code session, is not limited.
 */
export function checkStatusChange(
  task: Pick<board.Task, "id" | "claimed_by" | "status">,
  status: board.Status | undefined,
  agent: string,
  reviewer: boolean,
) {
  if (!status) return;
  if (task.claimed_by && task.claimed_by !== agent)
    throw new board.BoardError(`task ${task.id} is claimed by ${task.claimed_by}; only they can change its status`, 409);
  if (task.status === "backlog" && status !== "backlog")
    throw new board.BoardError(`task ${task.id} is in Backlog: only the person moves it out, after triage`, 403);
  if (status === "done" && !reviewer) throw new board.BoardError(`only a reviewer can mark task ${task.id} done: set it to "review" instead`, 403);
  if (status === "done" && (task.status !== "review" || task.claimed_by !== agent))
    throw new board.BoardError(`only a task in review that you claimed for review can be marked done (task ${task.id} is ${task.status})`, 409);
}

/** Whose task an agent may edit: one it claimed, created or is assigned to. The rest it can comment on. */
export function checkEdit(task: Pick<board.Task, "id" | "claimed_by" | "created_by" | "assignee">, agent: string, role: string) {
  if (task.claimed_by === agent || task.created_by === agent || task.assignee === agent || task.assignee === role) return;
  throw new board.BoardError(`task ${task.id} is not yours to change (claim it, or comment on it instead)`, 403);
}

/** One MCP server per request (stateless). `trusted` is the person; otherwise an agent run, held to checkStatusChange. */
function buildServer(agent: string, role: string, trusted: boolean) {
  const s = new McpServer(
    { name: "goatboard", version: "0.1.0" },
    {
      instructions: `Shared task board for a team of agents. You are "${agent}" (role: ${role}).
Workflow: claim a task → work on it → leave short progress comments → set the final status (review/done/blocked) with a note.
Mention other agents or the human with @name in comments to ask them something; they will be woken up.
Never leave a task you claimed in in_progress when you stop.`,
    },
  );

  s.registerTool(
    "whoami",
    { description: "Your agent name and role on the board.", inputSchema: {} },
    wrap(() => ({ agent, role })),
  );

  s.registerTool(
    "list_tasks",
    {
      description: "List tasks, optionally filtered by status and type (comma-separated) and/or assignee.",
      inputSchema: {
        status: z.string().optional().describe("e.g. 'todo,in_progress'"),
        type: z.string().optional().describe("task, feature, bug or epic; e.g. 'bug,feature'"),
        assignee: z.string().optional(),
      },
    },
    wrap((a: { status?: string; type?: string; assignee?: string }) =>
      board.listTasks(a).map(({ id, title, status, type, assignee, claimed_by, priority, parent_id }) => ({
        id,
        title,
        status,
        type,
        assignee,
        claimed_by,
        priority,
        parent_id,
      })),
    ),
  );

  s.registerTool(
    "get_task",
    { description: "Full task: description, dependencies, subtasks and the whole message thread.", inputSchema: { id: z.number().int() } },
    wrap((a: { id: number }) => board.getTask(a.id)),
  );

  s.registerTool(
    "claim_task",
    {
      description:
        "Claim a task so nobody else works on it. Without id, claims the best ready task for you. A todo task moves to in_progress; use from='review' to claim a task waiting for review.",
      inputSchema: { id: z.number().int().optional(), from: z.enum(["todo", "review"]).optional() },
    },
    wrap((a: { id?: number; from?: "todo" | "review" }) => board.claimTask(agent, { taskId: a.id, role, from: a.from }) ?? "nothing to claim"),
  );

  s.registerTool(
    "update_task",
    {
      description:
        "Change a task's status/type/assignee/priority/description. Moving it out of in_progress releases your claim. Always pass a note explaining the change.",
      inputSchema: {
        id: z.number().int(),
        status: status.optional(),
        type: type.optional().describe("task, feature, bug, or epic for a task that groups subtasks"),
        assignee: z.string().nullable().optional().describe("agent name or role; null to unassign"),
        priority: z.number().int().optional(),
        title: z.string().optional(),
        description: z.string().optional(),
        note: z.string().optional().describe("why: recorded in the thread"),
      },
    },
    wrap(({ id, note, ...patch }: { id: number; note?: string } & board.TaskPatch) => {
      if (!trusted) {
        const t = board.getTask(id);
        checkEdit(t, agent, role);
        checkStatusChange(t, patch.status, agent, isReviewer(agent));
      }
      if (!trusted && patch.status === "done") {
        checkReviewed(id, agent);
        // a gated task needs two keys: this approval may be the first one
        const g = approve(id, agent);
        if (!g.pass) return { gate: "waiting", message: g.message, note: note && board.addMessage(id, agent, note) };
      }
      return board.updateTask(id, patch, agent, note);
    }),
  );

  s.registerTool(
    "comment",
    {
      description: "Post a message in a task's thread. Use @name to mention (and wake up) another agent or @human.",
      inputSchema: { task_id: z.number().int(), body: z.string() },
    },
    wrap((a: { task_id: number; body: string }) => board.addMessage(a.task_id, agent, a.body)),
  );

  s.registerTool(
    "create_task",
    {
      description:
        "Create a task, e.g. a subtask of the one you are working on (parent_id). depends_on: ids that must be done before this one can start. type: task (default), feature, bug, or epic for one that will group subtasks.",
      inputSchema: {
        title: z.string(),
        description: z.string().optional(),
        type: type.optional(),
        assignee: z.string().optional().describe("agent name or role, e.g. 'dev'"),
        parent_id: z.number().int().optional(),
        depends_on: z.array(z.number().int()).optional(),
        priority: z.number().int().optional(),
        status: status.optional().describe("default todo"),
      },
    },
    wrap((a: board.NewTask) => {
      if (!trusted && (a.status === "done" || a.status === "review"))
        throw new board.BoardError(`a new task cannot start in ${a.status}: it has to be worked on and reviewed`, 403);
      // subtasks inherit the parent's working directory
      const workdir = a.parent_id ? board.getTask(a.parent_id).workdir : null;
      return board.createTask({ ...a, workdir: a.workdir ?? workdir }, agent);
    }),
  );

  s.registerTool(
    "merge_task",
    {
      description:
        "Ask the board to merge a reviewed top-level task's pull request (only for agents allowed to merge, on a task you claimed for review and did not work on). The board checks everything, waits for the person's approval if they require it and for the pull request's checks, merges the commit you reviewed, and marks the task done. Do not set the task to done yourself.",
      inputSchema: { id: z.number().int(), note: z.string().optional().describe("why it is ready: recorded in the thread") },
    },
    wrap(async (a: { id: number; note?: string }) => {
      try {
        if (!trusted && !canMerge(agent))
          throw new board.BoardError(`${agent} may not merge: the person can set can_merge: true in its agent file`, 403);
        if (!trusted) {
          // everything the request needs, before this approval counts as a key
          checkMergeRequest(a.id, agent, { trusted });
          checkReviewed(a.id, agent);
          const g = approve(a.id, agent);
          if (!g.pass) return { gate: "waiting", message: g.message };
        }
        return await requestMerge(a.id, agent, { trusted }, a.note);
      } catch (e) {
        // a refused request is recorded in the task's thread, with its reason, not only told to the agent
        if (e instanceof board.BoardError && e.code !== 404) board.addMessage(a.id, "system", `Refused ${agent}'s merge request: ${e.message}`);
        throw e;
      }
    }),
  );

  s.registerTool(
    "heartbeat",
    { description: "Renew your claim on a task during long work (claims expire after 10 min).", inputSchema: { id: z.number().int() } },
    wrap((a: { id: number }) => board.heartbeat(a.id, agent)),
  );

  s.registerTool(
    "inbox",
    { description: "Recent messages that mention you.", inputSchema: {} },
    wrap(() => board.inbox(agent)),
  );

  s.registerTool(
    "list_findings",
    {
      description:
        "Security findings imported from scanners, most severe first: the task each one is tracked by, tool, kind, rule, severity, CWE, where (one place per line) and state (open, fixed, dismissed). Use it to find findings that share a root cause, or to report on them.",
      inputSchema: {
        state: z.string().optional().describe("open, fixed or dismissed; e.g. 'open,fixed'"),
        severity: z.string().optional().describe("critical, high, medium, low or info; e.g. 'critical,high'"),
      },
    },
    // the fingerprint is the board's own business
    wrap((a: { state?: string; severity?: string }) => listFindings(a).map(({ fingerprint: _, ...f }) => f)),
  );

  s.registerTool(
    "import_findings",
    {
      description:
        "Hand the board a security scanner's report (SARIF, trufflehog JSON, OCSF/Prowler JSON or Nuclei JSONL) about the code of a task you claimed: each finding becomes a bug task in Backlog for the person to look at, and one already on the board is not duplicated. Only for agents allowed to import findings. Run the scanner from your working directory so the paths in the report are relative to it, and pass its output exactly as it wrote it: never write or edit a report yourself. A scan you import does not count as proof that a finding is fixed.",
      inputSchema: {
        report: z.string().describe("the scanner's output file, as text"),
        task_id: z.number().int().optional().describe("the task you claimed; its working directory is the scanned folder"),
        format: z.enum(FORMATS).optional().describe("detected when left out; needed for an empty trufflehog or Nuclei report"),
        min_severity: z.enum(SEVERITIES).optional().describe("leave out findings below this (default low)"),
        limit: z.number().int().min(0).optional().describe(`the most new tasks, the most severe first (at most ${AGENT_IMPORT_LIMIT} for agents)`),
        workdir: z.string().optional().describe("the person only: the scanned folder, when it is not a task's"),
      },
    },
    wrap((a: ImportArgs) => importAsCaller(a, agent, trusted)),
  );

  s.registerTool(
    "finding_metrics",
    {
      description:
        "Where the board stands on security findings: open by severity, fixed, verified and dismissed counts, mean days to fix (overall and by severity), the overdue ones against the SLA (critical 7 days, high 30, medium 90, low 180), the oldest open one, and what was found and fixed in the last 30 days.",
      inputSchema: {},
    },
    wrap(() => findingMetrics()),
  );

  s.registerTool(
    "list_agents",
    {
      description:
        "Agents on the board: what each one is for (description, role, which column it picks from), whether it is enabled, and what it is doing now. Use it to choose an assignee.",
      inputSchema: {},
    },
    wrap(() => {
      return agentSummaries(loadAgents(AGENTS_DIR), board.listAgents() as unknown as AgentState[]);
    }),
  );

  return s;
}

/**
 * An agent run is who its run token says, whatever the URL claims. The person may name themselves
 * with ?agent= and ?role= (e.g. to work next to the agents from their own Claude Code session).
 */
export async function handleMcp(req: Request, caller: Caller): Promise<Response> {
  let agent: string;
  let role: string;
  if (caller.kind === "run") {
    agent = caller.agent;
    role = caller.role;
  } else {
    const url = new URL(req.url);
    agent = url.searchParams.get("agent") ?? req.headers.get("x-agent") ?? "me";
    role = url.searchParams.get("role") ?? agent;
  }
  const server = buildServer(agent, role, caller.kind === "owner");
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(req);
}
