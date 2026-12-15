import * as board from "./db.ts";
import { redact } from "./findings.ts";
import { readRunLog } from "./runner.ts";

/**
 * The audit log: everything the board recorded (who created, moved, claimed, commented, approved, merged, imported or
 * dismissed what, and every run with its cost) plus every tool call each agent's runs made, read from their logs. One
 * JSON object per line (JSONL), oldest first, for a SIEM or for compliance evidence. Credentials with a recognizable
 * shape are redacted from every text.
 */

export interface AuditOptions {
  /** from this time on (ms or anything Date parses, such as 2026-12-01) */
  since?: string | number;
  /** up to this time */
  until?: string | number;
  /** leave out the agents' tool calls */
  tools?: boolean;
}

function time(v: string | number | undefined, name: string): number | undefined {
  if (v == null || v === "") return undefined;
  const n = typeof v === "number" || /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (!Number.isFinite(n)) throw new board.BoardError(`${name} is not a date: ${v}`);
  return n;
}

/** Every string inside a value, redacted. */
function scrub(v: unknown): unknown {
  if (typeof v === "string") return redact(v);
  if (Array.isArray(v)) return v.map(scrub);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x)]));
  return v;
}

export function auditRecords(opts: AuditOptions = {}): Record<string, unknown>[] {
  const since = time(opts.since, "since") ?? 0;
  const until = time(opts.until, "until") ?? Number.MAX_SAFE_INTEGER;
  const out: { at: number; order: number; rec: Record<string, unknown> }[] = [];
  const events = board.db.prepare("SELECT * FROM events WHERE created_at >= ? AND created_at <= ? ORDER BY id").all(since, until) as unknown as (Omit<
    board.BoardEvent,
    "payload"
  > & { payload: string })[];
  for (const e of events)
    out.push({
      at: e.created_at,
      order: e.id,
      rec: {
        ts: new Date(e.created_at).toISOString(),
        source: "board",
        id: e.id,
        type: e.type,
        actor: e.actor,
        task_id: e.task_id,
        data: JSON.parse(e.payload),
      },
    });
  if (opts.tools !== false) {
    const runs = board.db
      .prepare("SELECT * FROM runs WHERE started_at >= ? AND started_at <= ? ORDER BY id")
      .all(since, until) as unknown as board.Run[];
    for (const r of runs) {
      let seq = 0;
      for (const l of readRunLog(r)) {
        if (l.kind !== "tool") continue;
        out.push({
          at: r.started_at,
          order: Number.MAX_SAFE_INTEGER / 2 + r.id * 10_000 + seq,
          rec: {
            ts: new Date(r.started_at).toISOString(),
            source: "run",
            type: "run.tool",
            run_id: r.id,
            seq: seq++,
            agent: r.agent,
            task_id: r.task_id,
            tool: l.text,
          },
        });
      }
    }
  }
  return out.sort((a, b) => a.at - b.at || a.order - b.order).map((x) => scrub(x.rec) as Record<string, unknown>);
}

export const auditJsonl = (opts: AuditOptions = {}) =>
  auditRecords(opts)
    .map((r) => `${JSON.stringify(r)}\n`)
    .join("");
