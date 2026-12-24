// Sessions and tokens of AI coding tools, from their session logs on this machine. Nothing else in their folders is read.
//
// The formats belong to other companies and can change. Checked on Dec 23, 2026, with the logs of both tools:
// - Claude Code: ~/.claude/projects/<project>/<session>.jsonl, helper agents in folders below <session>/. An answer is one
//   line of type "assistant" per block, each with the same message.id and message.usage. A session that is continued as a
//   copy starts with the old lines, with their old times and ids. No line holds a weekly limit.
// - Codex: ~/.codex/sessions/<year>/<month>/<day>/rollout-*.jsonl. The first line is "session_meta". Each "token_count"
//   event has last_token_usage and total_token_usage. The same total twice is the same use, told again. rate_limits.primary
//   has used_percent, window_minutes (10080 for a week) and resets_at.
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Definition, Point } from "../protocol";
import { SourceProblem, type Source } from "./source";

const EVERY_SEC = 300;
/** A tool can write a line some time after the moment it is about. Up to this age, such a line still counts. */
const LATE_SEC = 3600;
const WEEK_MINUTES = 10080;
const READ_BYTES = 1024 * 1024;

const TOOLS = {
  claude_code: { label: "Claude Code", folder: ".claude/projects", marks: ['"assistant"'] },
  codex: { label: "Codex", folder: ".codex/sessions", marks: ['"token_count"', '"session_meta"'] },
} as const;
type Tool = keyof typeof TOOLS;

type Count = { sessions: number; tokens: number };
type Log = {
  /** Everything before this byte is counted. */
  at: number;
  /** The session is counted, or is not one of its own. */
  begun?: boolean;
  /** Codex: total_tokens of the last event. */
  total?: number;
};
type Memory = {
  /** Per local Monday, such as "2026-12-21": this week and the one before. */
  weeks: Record<string, Partial<Record<Tool, Count>>>;
  /** Claude Code answers of the last LATE_SEC, with their times. */
  ids: Record<string, number>;
  /** Logs that changed in the last LATE_SEC. An older one that goes on is read from its start, and the times decide. */
  logs: Record<string, Log>;
  /** Codex: the newest weekly limit found. */
  limit?: { at: number; used_pct: number; resets_at: number };
};

export function aiTools({ home = homedir() } = {}): Source {
  return {
    name: "ai_tools",
    everySec: EVERY_SEC,
    onByDefault: true,
    usage: "vindu source on ai_tools",
    async collect({ now, slot, since, memory: before, signal }) {
      const folders = Object.entries(TOOLS).map(([tool, { folder }]) => ({ tool: tool as Tool, folder: join(home, folder) }));
      const found: typeof folders = [];
      for (const item of folders) if (await stat(item.folder).then((s) => s.isDirectory(), () => false)) found.push(item);
      if (!found.length) throw new SourceProblem("unavailable", "No session logs of Claude Code or Codex on this machine.");

      const fresh = since === undefined || !before;
      const memory: Memory = fresh ? { weeks: {}, ids: {}, logs: {} } : structuredClone(before);
      const [thisWeek, lastWeek] = [monday(now), monday(monday(now) - 86_400)];
      const from = fresh ? slot - EVERY_SEC : since;
      const unread = { lines: 0, logs: 0 };
      const counts: Partial<Record<Tool, Count>> = {};

      if (from < slot) {
        // The first run reads two weeks for the document, but only the last interval becomes points.
        const oldest = fresh ? lastWeek : from - LATE_SEC;
        const logs: Memory["logs"] = {};
        for (const { tool, folder } of found) {
          const count = (counts[tool] = { sessions: 0, tokens: 0 });
          const add = (what: keyof Count, at: number, amount: number) => {
            if (!fresh || at >= from) count[what] += amount;
            const week = (memory.weeks[dayOf(monday(at))] ??= {});
            (week[tool] ??= { sessions: 0, tokens: 0 })[what] += amount;
          };
          for (const file of await logsSince(folder, oldest)) {
            if (signal.aborted) return {};
            try {
              const log = await readLog(tool, file, { memory, slot, oldest, add, unread });
              if (log) logs[file] = log;
            } catch {
              if (memory.logs[file]) logs[file] = memory.logs[file];
              unread.logs++;
            }
          }
        }
        memory.logs = logs;
        memory.weeks = Object.fromEntries(Object.entries(memory.weeks).filter(([day]) => day >= dayOf(lastWeek)));
        memory.ids = Object.fromEntries(Object.entries(memory.ids).filter(([, at]) => at >= slot - LATE_SEC));
      }

      const doc: Record<string, unknown> = { week_start: dayOf(thisWeek) };
      for (const { tool } of found) {
        const week = (start: number) => memory.weeks[dayOf(start)]?.[tool] ?? { sessions: 0, tokens: 0 };
        doc[tool] = { this_week: week(thisWeek), last_week: week(lastWeek) };
      }
      const { limit } = memory;
      if (doc.codex && limit && limit.resets_at > now) Object.assign(doc.codex, { weekly_limit: { used_pct: limit.used_pct, resets_at: limit.resets_at } });

      const definitions: Definition[] = found.flatMap(({ tool }) => [
        { key: `ai_tools.${tool}.sessions`, type: "series", unit: "count", label: `${TOOLS[tool].label} sessions`, intervalSec: EVERY_SEC },
        { key: `ai_tools.${tool}.tokens`, type: "series", unit: "tokens", label: `${TOOLS[tool].label} tokens`, intervalSec: EVERY_SEC },
      ]);
      definitions.push({ key: "ai_tools.usage", type: "latest", label: "AI tools by week", intervalSec: EVERY_SEC });
      const points: Point[] = Object.entries(counts).flatMap(([tool, count]) => Object.entries(count).map(([what, value]) => ({ key: `ai_tools.${tool}.${what}`, ts: slot - EVERY_SEC, value })));
      const notes = [
        ...folders.filter((item) => !found.includes(item)).map(({ tool }) => `No session logs of ${TOOLS[tool].label} on this machine.`),
        unread.lines && `${unread.lines} ${unread.lines === 1 ? "line" : "lines"} could not be read in the last run.`,
        unread.logs && `${unread.logs} ${unread.logs === 1 ? "log" : "logs"} could not be opened in the last run.`,
      ];
      return { definitions, points, snapshots: [{ key: "ai_tools.usage", ts: now, doc }], memory, note: notes.filter(Boolean).join(" ") || undefined };
    },
  };
}

/**
 * The logs below a folder that changed since then. Links are not followed, because one could lead to a file with a
 * sign-in. That is why this does not use the recursive readdir of Bun, which follows them.
 */
async function logsSince(folder: string, since: number): Promise<string[]> {
  const changed: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) changed.push(...(await logsSince(path, since)));
    else if (entry.isFile() && entry.name.endsWith(".jsonl") && (await stat(path).then((s) => s.mtimeMs / 1000 >= since, () => false))) changed.push(path);
  }
  return changed;
}

type Reading = {
  memory: Memory;
  slot: number;
  /** Older lines were counted by an earlier run, or are not wanted. */
  oldest: number;
  add(what: keyof Count, at: number, amount: number): void;
  unread: { lines: number };
};

/** Counts what is new in one log. Answers with the place to go on from, if the log is one to remember. */
async function readLog(tool: Tool, path: string, { memory, slot, oldest, add, unread }: Reading) {
  const file = await open(path, "r");
  try {
    const { size, mtimeMs } = await file.stat();
    let log: Log = { ...memory.logs[path] } as Log;
    if (!(log.at <= size)) log = { at: 0 };

    log.at = await readLines(file, log.at, (line) => {
      if (!line.length) return true;
      const whole = line[0] === 123 && line.at(-1) === 125; // { and }
      if (whole && !TOOLS[tool].marks.some((mark) => line.includes(mark))) return true;
      try {
        if (!whole) throw new Error("not a JSON object");
        const entry = JSON.parse(line.toString());
        const at = Date.parse(entry.timestamp) / 1000;
        const take = tool === "codex" ? codexLine(entry, log) : claudeLine(entry, path);
        if (!take) return true;
        if (Number.isNaN(at)) throw new Error("no time");
        if (at >= slot) return false; // for the next run
        if (take.session && !log.begun && at >= oldest) add("sessions", at, 1);
        if (take.session !== undefined) log.begun = true;
        if (take.total !== undefined) log.total = take.total;
        if (take.limit && !(memory.limit && memory.limit.at > at)) memory.limit = { at, ...take.limit };
        const known = take.id !== undefined && Object.hasOwn(memory.ids, take.id);
        if (at >= oldest && !known) add("tokens", at, take.tokens);
        if (take.id !== undefined && !known) memory.ids[take.id] = at;
      } catch {
        unread.lines++;
      }
      return true;
    });
    return mtimeMs / 1000 >= slot - LATE_SEC ? log : undefined;
  } finally {
    await file.close();
  }
}

/** What one line says. `session` is true for the start of a session and false for the start of a helper's log. */
type Line = { tokens: number; session?: boolean; id?: string; total?: number; limit?: { used_pct: number; resets_at: number } };

function claudeLine(entry: any, path: string): Line | undefined {
  if (entry.type !== "assistant" || !entry.message?.usage) return undefined;
  const { id, usage } = entry.message;
  if (typeof id !== "string") throw new Error("no id");
  const tokens = sum(usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens, usage.output_tokens);
  return { id, tokens, session: !path.includes("/subagents/") };
}

function codexLine({ type, payload }: any, log: Log): Line | undefined {
  if (type === "session_meta") return { tokens: 0, session: !payload?.source?.subagent && payload?.thread_source !== "subagent" };
  if (payload?.type !== "token_count") return undefined;
  const { info, rate_limits: limits } = payload;
  const weekly = limits?.primary?.window_minutes === WEEK_MINUTES && (limits.limit_id ?? "codex") === "codex" ? limits.primary : undefined;
  const limit = Number.isFinite(weekly?.used_percent) && Number.isInteger(weekly.resets_at) ? { used_pct: weekly.used_percent, resets_at: weekly.resets_at } : undefined;
  if (!info) return { tokens: 0, limit };
  const total = sum(info.total_token_usage?.total_tokens);
  return { tokens: total === log.total ? 0 : sum(info.last_token_usage?.total_tokens), total, limit };
}

function sum(...numbers: unknown[]): number {
  return numbers.reduce<number>((all, value) => {
    if (value === undefined || value === null) return all;
    if (typeof value !== "number" || !(value >= 0)) throw new Error("not a count");
    return all + value;
  }, 0);
}

/** Gives each whole line from byte `at` on, until `each` says false. Answers with the byte after the last line taken. */
async function readLines(file: Awaited<ReturnType<typeof open>>, at: number, each: (line: Buffer) => boolean): Promise<number> {
  const chunk = Buffer.alloc(READ_BYTES);
  let rest = Buffer.alloc(0);
  for (;;) {
    const { bytesRead } = await file.read(chunk, 0, chunk.length, at + rest.length);
    if (!bytesRead) return at; // what is left is still being written
    const data = Buffer.concat([rest, chunk.subarray(0, bytesRead)]);
    let start = 0;
    for (let end; (end = data.indexOf(10, start)) >= 0; start = end + 1) if (!each(data.subarray(start, end))) return at + start;
    at += start;
    rest = data.subarray(start);
  }
}

/** 0:00 of the Monday of that week, in local time. */
function monday(at: number): number {
  const day = new Date(at * 1000);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() - ((day.getDay() + 6) % 7)).getTime() / 1000;
}

/** Such as "2026-12-23", in local time. */
export function dayOf(at: number): string {
  const day = new Date(at * 1000);
  return [day.getFullYear(), day.getMonth() + 1, day.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
}
