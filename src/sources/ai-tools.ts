// Sessions and tokens of AI coding tools, from their session logs on this machine. Nothing else in their folders is read.
//
// The formats belong to other companies and can change. Checked on Dec 23, 2026, with the logs of both tools:
// - Claude Code: ~/.claude/projects/<project>/<session>.jsonl, helper agents in folders below <session>/. An answer is one
//   line of type "assistant" per block, each with the same message.id and message.usage. A session that is continued as a
//   copy starts with the old lines, with their old times and ids. No line holds a weekly limit.
// - Both can be told to use another folder, for a second account: CLAUDE_CONFIG_DIR and CODEX_HOME. The service does not
//   see these settings, so every folder of the home counts whose name begins the same way, such as ~/.claude-work.
//   Two of them can hold copies of one log, and the session can go on in each. So all copies are read, and what has the
//   same id counts once. A log keeps its file name in a copy, and no two sessions have the same.
// - Codex: ~/.codex/sessions/<year>/<month>/<day>/rollout-*.jsonl. The first line is "session_meta". Each "token_count"
//   event has last_token_usage and total_token_usage. The same total twice is the same use, told again. rate_limits.primary
//   has used_percent, window_minutes (10080 for a week) and resets_at.
import { open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Definition, Point } from "../protocol";
import { last30Days } from "./provider";
import { SourceProblem, type Source } from "./source";

const EVERY_SEC = 300;
/** A tool can write a line some time after the moment it is about. Up to this age, such a line still counts. */
const LATE_SEC = 3600;
const WEEK_MINUTES = 10080;
const READ_BYTES = 1024 * 1024;

const TOOLS = {
  claude_code: { label: "Claude Code", folder: ".claude", logs: "projects", marks: ['"assistant"'] },
  codex: { label: "Codex", folder: ".codex", logs: "sessions", marks: ['"token_count"', '"session_meta"'] },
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
  /** Per local day, such as "2026-12-21": the last 30. */
  days: Record<string, Partial<Record<Tool, Count>>>;
  /** The day of the oldest log of each tool. What was before it nobody knows, and that is not 0. */
  first: Partial<Record<Tool, string>>;
  /** What was counted of the last LATE_SEC, with its time: answers of Claude Code, events of Codex, and sessions by file name. */
  ids: Record<string, number>;
  /** Logs that changed in the last LATE_SEC. An older one that goes on is read from its start, and the times decide. */
  logs: Record<string, Log>;
  /** The log folders whose 30 days are counted. Missing before 0.1.5, which reads them once more. */
  folders?: string[];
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
      const tools = await Promise.all(Object.keys(TOOLS).map(async (tool) => ({ tool: tool as Tool, folders: await foldersOf(tool as Tool, home) })));
      const found = tools.filter(({ folders }) => folders.length);
      if (!found.length) throw new SourceProblem("unavailable", "No session logs of Claude Code or Codex on this machine.");

      const from = since === undefined || !before ? slot - EVERY_SEC : since;
      // An account that shows up later brings its old logs. 0.1.1 and older remembered weeks
      const added = found.flatMap(({ folders }) => folders).filter((folder) => !before?.folders?.includes(folder));
      // One without a log waits: its logs can still be copied into it
      const withLogs = (await Promise.all(added.map(async (folder) => ((await logsBelow(folder)).length ? [folder] : [])))).flat();
      const updated = since !== undefined && before && (!before.days || withLogs.length > 0);
      if (updated && from >= slot) return {}; // a late line of the last interval still belongs to the next points
      const fresh = since === undefined || !before || updated;
      const memory: Memory = fresh ? { days: {}, first: {}, ids: {}, logs: {} } : structuredClone(before);
      const dates = last30Days(dayOf(now));
      const [thisWeek, lastWeek] = [monday(now), monday(monday(now) - 86_400)].map(dayOf);
      const unread = { lines: 0, logs: 0 };
      const counts: Partial<Record<Tool, Count>> = {};

      if (fresh || from < slot) {
        for (const { tool } of found) counts[tool] = { sessions: 0, tokens: 0 };
        const oldest = fresh ? new Date(`${dates[0]}T00:00`).getTime() / 1000 : from - LATE_SEC;
        // The first run reads 30 days for the documents, but only the last interval becomes points. After an update, and with a new account, they go on where they stopped.
        const isPoint = (at: number, told: boolean) => (updated ? !told && at >= from - LATE_SEC : !fresh || at >= from);
        const logs: Memory["logs"] = {};
        for (const { tool, folders } of found) {
          const add: Reading["add"] = (what, at, amount, told) => {
            if (isPoint(at, told)) counts[tool]![what] += amount;
            const date = dayOf(at);
            if (!(memory.first[tool]! <= date)) memory.first[tool] = date;
            ((memory.days[date] ??= {})[tool] ??= { sessions: 0, tokens: 0 })[what] += amount;
          };
          // Something from before the 30 days shows that a day without a log had nothing. A later run does not read back that far.
          const older = () => void (fresh && (memory.first[tool] = dates[0]));
          // 0.1.1 read only the first folder. It comes first here too, so a copy does not send again what was told there.
          for (const { path: file, at } of (await Promise.all(folders.map(logsBelow))).flat()) {
            if (signal.aborted) return {};
            if (at < oldest) {
              older();
              continue;
            }
            try {
              const log = await readLog(tool, file, { memory, before: updated ? before : undefined, slot, oldest, add, older, unread });
              if (log) logs[file] = log;
            } catch {
              if (memory.logs[file]) logs[file] = memory.logs[file];
              unread.logs++;
            }
          }
        }
        memory.logs = logs;
        memory.folders = [...(before?.folders ?? []), ...withLogs];
        if (updated && before.days) keepMore(memory, before);
        memory.days = Object.fromEntries(Object.entries(memory.days).filter(([date]) => date >= dates[0]));
        memory.ids = Object.fromEntries(Object.entries(memory.ids).filter(([, at]) => at >= slot - LATE_SEC));
      }

      const none = { sessions: 0, tokens: 0 };
      const doc: Record<string, unknown> = { week_start: thisWeek };
      for (const { tool } of found) {
        const week = (start: string, end = "9") =>
          Object.entries(memory.days).reduce((all, [date, { [tool]: one = none }]) => (date >= start && date < end ? { sessions: all.sessions + one.sessions, tokens: all.tokens + one.tokens } : all), none);
        doc[tool] = { this_week: week(thisWeek), last_week: week(lastWeek, thisWeek) };
      }
      const days = dates.flatMap((date) => {
        const known = found.filter(({ tool }) => memory.first[tool]! <= date).map(({ tool }) => [tool, memory.days[date]?.[tool] ?? none]);
        return known.length ? [{ date, ...Object.fromEntries(known) }] : [];
      });
      const { limit } = memory;
      if (doc.codex && limit && limit.resets_at > now) Object.assign(doc.codex, { weekly_limit: { used_pct: limit.used_pct, resets_at: limit.resets_at } });

      const definitions: Definition[] = found.flatMap(({ tool }) => [
        { key: `ai_tools.${tool}.sessions`, type: "series", unit: "count", label: `${TOOLS[tool].label} sessions`, intervalSec: EVERY_SEC },
        { key: `ai_tools.${tool}.tokens`, type: "series", unit: "tokens", label: `${TOOLS[tool].label} tokens`, intervalSec: EVERY_SEC },
      ]);
      definitions.push({ key: "ai_tools.usage", type: "latest", label: "AI tools by week", intervalSec: EVERY_SEC }, { key: "ai_tools.by_day", type: "latest", label: "AI tools by day", intervalSec: EVERY_SEC });
      const points: Point[] = Object.entries(from < slot ? counts : {}).flatMap(([tool, count]) => Object.entries(count).map(([what, value]) => ({ key: `ai_tools.${tool}.${what}`, ts: slot - EVERY_SEC, value })));
      const notes = [
        ...tools.filter((item) => !found.includes(item)).map(({ tool }) => `No session logs of ${TOOLS[tool].label} on this machine.`),
        unread.lines && `${unread.lines} ${unread.lines === 1 ? "line" : "lines"} could not be read in the last run.`,
        unread.logs && `${unread.logs} ${unread.logs === 1 ? "log" : "logs"} could not be opened in the last run.`,
      ];
      return { definitions, points, snapshots: [{ key: "ai_tools.usage", ts: now, doc }, ...(days.length ? [{ key: "ai_tools.by_day", ts: now, doc: { days } }] : [])], memory, note: notes.filter(Boolean).join(" ") || undefined };
    },
  };
}

/** After all 30 days were read again: what was counted stays, also when its log is deleted since.
 * shortcut: on a day with both a deleted log and new use, the larger number counts and not the sum. Better only with an id kept for each line of 30 days. */
function keepMore(memory: Memory, { days, first, limit }: Memory) {
  for (const [date, tools] of Object.entries(days)) {
    for (const [name, { sessions, tokens }] of Object.entries(tools)) {
      const now = ((memory.days[date] ??= {})[name as Tool] ??= { sessions: 0, tokens: 0 });
      Object.assign(now, { sessions: Math.max(now.sessions, sessions), tokens: Math.max(now.tokens, tokens) });
    }
  }
  for (const [name, date] of Object.entries(first)) if (!(memory.first[name as Tool]! <= date)) memory.first[name as Tool] = date;
  if (limit && !(memory.limit && memory.limit.at > limit.at)) memory.limit = limit;
}

/** The log folders of all accounts of a tool. Two names can lead to one folder, and that one counts once. */
async function foldersOf(tool: Tool, home: string): Promise<string[]> {
  const { folder, logs } = TOOLS[tool];
  const places = new Map<string, string>();
  for (const name of (await readdir(home).catch(() => [])).filter((name) => name.startsWith(folder)).sort()) {
    const path = join(home, name, logs);
    const place = await realpath(path).catch(() => undefined);
    if (place && !places.has(place) && (await stat(place).then((s) => s.isDirectory(), () => false))) places.set(place, path);
  }
  return [...places.values()];
}

type Found = { path: string; at: number };

/**
 * All logs with their time of change. Links are not followed, because one could lead to a file with a sign-in. That is
 * why this does not use the recursive readdir of Bun, which follows them.
 */
async function logsBelow(folder: string): Promise<Found[]> {
  const found: Found[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) found.push(...(await logsBelow(path)));
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) await stat(path).then((s) => found.push({ path, at: s.mtimeMs / 1000 }), () => {});
  }
  return found;
}

type Reading = {
  memory: Memory;
  /** What was read before, when all 30 days are read again. */
  before?: Pick<Memory, "ids" | "logs">;
  slot: number;
  /** Older lines were counted by an earlier run, or are not wanted. */
  oldest: number;
  /** `told`: an earlier run had counted it. */
  add(what: keyof Count, at: number, amount: number, told: boolean): void;
  /** There is something from before `oldest`. */
  older(): void;
  unread: { lines: number };
};

/** Counts what is new in one log. Answers with the place to go on from, if the log is one to remember. */
async function readLog(tool: Tool, path: string, { memory, before, slot, oldest, add, older, unread }: Reading) {
  const file = await open(path, "r");
  try {
    const { size, mtimeMs } = await file.stat();
    const name = basename(path);
    let log: Log = { ...memory.logs[path] } as Log;
    if (!(log.at <= size)) log = { at: 0 };

    log.at = await readLines(file, log.at, (line, start) => {
      if (!line.length) return true;
      const whole = line[0] === 123 && line.at(-1) === 125; // { and }
      if (whole && !TOOLS[tool].marks.some((mark) => line.includes(mark))) return true;
      try {
        if (!whole) throw new Error("not a JSON object");
        const entry = JSON.parse(line.toString());
        const at = Date.parse(entry.timestamp) / 1000;
        const take = tool === "codex" ? codexLine(entry, log, name) : claudeLine(entry, path);
        if (!take) return true;
        if (Number.isNaN(at)) throw new Error("no time");
        if (at >= slot) return false; // for the next run
        if (at < oldest) older();
        const isIn = (id = "") => Object.hasOwn(before?.ids ?? {}, id);
        const told = start < (before?.logs[path]?.at ?? 0) || isIn(take.id);
        if (take.session && !log.begun && at >= oldest && !Object.hasOwn(memory.ids, name)) {
          add("sessions", at, 1, told || isIn(name));
          memory.ids[name] = at;
        }
        if (take.session !== undefined) log.begun = true;
        if (take.total !== undefined) log.total = take.total;
        if (take.limit && !(memory.limit && memory.limit.at > at)) memory.limit = { at, ...take.limit };
        const known = take.id !== undefined && Object.hasOwn(memory.ids, take.id);
        if (at >= oldest && !known) add("tokens", at, take.tokens, told);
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

function codexLine({ type, timestamp, payload }: any, log: Log, name: string): Line | undefined {
  if (type === "session_meta") return { tokens: 0, session: !payload?.source?.subagent && payload?.thread_source !== "subagent" };
  if (payload?.type !== "token_count") return undefined;
  const { info, rate_limits: limits } = payload;
  const weekly = limits?.primary?.window_minutes === WEEK_MINUTES && (limits.limit_id ?? "codex") === "codex" ? limits.primary : undefined;
  const limit = Number.isFinite(weekly?.used_percent) && Number.isInteger(weekly.resets_at) ? { used_pct: weekly.used_percent, resets_at: weekly.resets_at } : undefined;
  if (!info) return { tokens: 0, limit };
  const total = sum(info.total_token_usage?.total_tokens);
  return { id: `${name} ${timestamp} ${total}`, tokens: total === log.total ? 0 : sum(info.last_token_usage?.total_tokens), total, limit };
}

function sum(...numbers: unknown[]): number {
  return numbers.reduce<number>((all, value) => {
    if (value === undefined || value === null) return all;
    if (typeof value !== "number" || !(value >= 0)) throw new Error("not a count");
    return all + value;
  }, 0);
}

/** Gives each whole line from byte `at` on, until `each` says false. Answers with the byte after the last line taken. */
async function readLines(file: Awaited<ReturnType<typeof open>>, at: number, each: (line: Buffer, start: number) => boolean): Promise<number> {
  const chunk = Buffer.alloc(READ_BYTES);
  let rest = Buffer.alloc(0);
  for (;;) {
    const { bytesRead } = await file.read(chunk, 0, chunk.length, at + rest.length);
    if (!bytesRead) return at; // what is left is still being written
    const data = Buffer.concat([rest, chunk.subarray(0, bytesRead)]);
    let start = 0;
    for (let end; (end = data.indexOf(10, start)) >= 0; start = end + 1) if (!each(data.subarray(start, end), at + start)) return at + start;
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
