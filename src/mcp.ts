import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { AGENTS_DIR, type AgentState, agentSummaries, loadAgents } from "./agents.ts";
import * as board from "./db.ts";

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }] });
const wrap =
  <A>(fn: (a: A) => unknown) =>
  async (a: A) => {
    try {
      return ok(fn(a));
    } catch (e) {
      return fail(e);
    }
  };

const status = z.enum(board.STATUSES);
const type = z.enum(board.TASK_TYPES);

/** One MCP server per request (stateless); the agent's identity comes from the URL. */
function buildServer(agent: string, role: string) {
  const s = new McpServer(
    { name: "agent-board", version: "0.1.0" },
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
    wrap(({ id, note, ...patch }: { id: number; note?: string } & board.TaskPatch) => board.updateTask(id, patch, agent, note)),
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
      // subtasks inherit the parent's working directory
      const workdir = a.parent_id ? board.getTask(a.parent_id).workdir : null;
      return board.createTask({ ...a, workdir: a.workdir ?? workdir }, agent);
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

export async function handleMcp(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const agent = url.searchParams.get("agent") ?? req.headers.get("x-agent") ?? "anonymous";
  const role = url.searchParams.get("role") ?? agent;
  const server = buildServer(agent, role);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(req);
}
