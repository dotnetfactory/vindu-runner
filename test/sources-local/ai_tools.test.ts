import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { aiTools } from "../../src/sources/ai-tools";
import { newHome } from "../core/helpers";
import { check, DAY, doc, HOUR, MIN, NOON, points, put, runAt, runner } from "./helpers";

// Weeks and days are local, so the tests say where the machine is. NOON is 7:00 there.
const zone = process.env.TZ;
beforeEach(() => void (process.env.TZ = "America/New_York"));
afterEach(() => void (process.env.TZ = zone ?? "UTC"));

const FIVE = 5 * MIN;
const iso = (at: number) => new Date(at * 1000).toISOString();
const lines = (...items: unknown[]) => items.map((item) => (typeof item === "string" ? item : JSON.stringify(item)) + "\n").join("");

/** One line of a made-up Claude Code log. One answer gives several lines with the same id. */
const claude = (at: number, id: string, tokens = 100, more = {}) => ({
  type: "assistant",
  timestamp: iso(at),
  sessionId: "made-up",
  cwd: "/made-up/secret-folder",
  message: { id, role: "assistant", content: [{ type: "text", text: "secret answer" }], usage: { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: tokens - 6 } },
  ...more,
});
const prompt = (at: number) => ({ type: "user", timestamp: iso(at), message: { role: "user", content: 'secret prompt with "type":"assistant" in it' } });

const meta = (at: number, more = {}) => ({ type: "session_meta", timestamp: iso(at), payload: { id: "made-up", timestamp: iso(at), cwd: "/made-up/secret-folder", source: "cli", ...more } });
const tokens = (at: number, last: number, total: number, limits?: object) => ({
  type: "event_msg",
  timestamp: iso(at),
  payload: { type: "token_count", info: { last_token_usage: { input_tokens: last - 1, output_tokens: 1, total_tokens: last }, total_token_usage: { total_tokens: total } }, ...(limits && { rate_limits: limits }) },
});
const weekly = (used_percent: number, resets_at: number) => ({ limit_id: "codex", primary: { used_percent, window_minutes: 10080, resets_at }, secondary: null });

function machine() {
  const home = newHome();
  const claudeLog = (name: string) => join(home, ".claude/projects/-made-up-secret-folder", name);
  const codexLog = (name: string) => join(home, ".codex/sessions/2026/12/23", name);
  return { home, claudeLog, codexLog, run: runner(aiTools({ home })) };
}

test("names, types and units are those of the data model", async () => {
  const { claudeLog, codexLog, run } = machine();
  put(claudeLog("a.jsonl"), lines(claude(NOON - MIN, "m1")));
  put(codexLog("r.jsonl"), lines(meta(NOON - MIN)));
  const { definitions } = await run(NOON);
  expect(definitions!.map(({ key, type, unit, intervalSec }) => [key, type, unit, intervalSec])).toEqual([
    ["ai_tools.claude_code.sessions", "series", "count", 300],
    ["ai_tools.claude_code.tokens", "series", "tokens", 300],
    ["ai_tools.codex.sessions", "series", "count", 300],
    ["ai_tools.codex.tokens", "series", "tokens", 300],
    ["ai_tools.usage", "latest", undefined, 300],
    ["ai_tools.by_day", "latest", undefined, 300],
  ]);
});

test("no logs at all is unavailable, and one missing tool is only a note", async () => {
  const { home, claudeLog, run } = machine();
  expect(await run(NOON).catch((e) => e)).toMatchObject({ state: "unavailable", message: expect.stringContaining("Claude Code") });
  mkdirSync(join(home, ".claude/projects"), { recursive: true });
  put(claudeLog("a.jsonl"), lines(claude(NOON - MIN, "m1")));
  const result = await run(NOON);
  expect(result.note).toContain("Codex");
  expect(Object.keys(points(result))).toEqual(["ai_tools.claude_code.sessions", "ai_tools.claude_code.tokens"]);
  expect(doc(result, "ai_tools.usage").codex).toBeUndefined();
});

test("Claude Code: each message id counts once, also over two runs and in a copied session", async () => {
  const { claudeLog, run } = machine();
  const log = claudeLog("a.jsonl");
  put(log, lines(prompt(NOON - 90), claude(NOON - 80, "m1"), claude(NOON - 70, "m1"), claude(NOON - 5, "m2", 50)));
  expect(points(await run(NOON))).toEqual({ "ai_tools.claude_code.sessions": 1, "ai_tools.claude_code.tokens": 150 });

  appendFileSync(log, lines(claude(NOON + 5, "m2", 50), claude(NOON + 20, "m3", 7)));
  // A session that goes on in a new file starts with a copy of the old lines.
  put(claudeLog("b.jsonl"), lines(claude(NOON - 2 * DAY, "old", 1000), claude(NOON - 80, "m1"), claude(NOON + 20, "m3", 7), claude(NOON + 30, "m4", 8)));
  const next = await run(NOON + FIVE);
  expect(next.points).toEqual([
    { key: "ai_tools.claude_code.sessions", ts: NOON, value: 0 },
    { key: "ai_tools.claude_code.tokens", ts: NOON, value: 15 },
  ]);
  expect(doc(next, "ai_tools.usage").claude_code.this_week.tokens).toBe(165);
});

test("the answers of helper agents count as tokens, not as sessions", async () => {
  const { claudeLog, codexLog, run } = machine();
  put(claudeLog("a.jsonl"), lines(claude(NOON - 80, "m1")));
  put(claudeLog("a/subagents/agent-1.jsonl"), lines(claude(NOON - 70, "m2", 20)));
  put(codexLog("r.jsonl"), lines(meta(NOON - 60), tokens(NOON - 50, 10, 10)));
  put(codexLog("s.jsonl"), lines(meta(NOON - 60, { source: { subagent: {} } }), tokens(NOON - 50, 5, 5)));
  put(codexLog("t.jsonl"), lines(meta(NOON - 60, { source: "exec", thread_source: "subagent" }), tokens(NOON - 50, 5, 5)));
  expect(points(await run(NOON))).toEqual({ "ai_tools.claude_code.sessions": 1, "ai_tools.claude_code.tokens": 120, "ai_tools.codex.sessions": 1, "ai_tools.codex.tokens": 20 });
});

test("Codex: an event that repeats the same total counts once", async () => {
  const { codexLog, run } = machine();
  const log = codexLog("r.jsonl");
  put(log, lines(meta(NOON - 90), tokens(NOON - 80, 10, 10), tokens(NOON - 70, 10, 10), { type: "event_msg", timestamp: iso(NOON - 60), payload: { type: "token_count", info: null } }));
  expect(points(await run(NOON))["ai_tools.codex.tokens"]).toBe(10);
  appendFileSync(log, lines(tokens(NOON + 5, 10, 10), tokens(NOON + 6, 4, 14)));
  expect(points(await run(NOON + FIVE))).toMatchObject({ "ai_tools.codex.tokens": 4, "ai_tools.codex.sessions": 0 });
});

test("what belongs to the interval that is not over waits, and a late run loses nothing", async () => {
  const { claudeLog, run } = machine();
  const log = claudeLog("a.jsonl");
  put(log, lines(claude(NOON - 10, "m1", 10), claude(NOON + 10, "m2", 20), claude(NOON + 4 * MIN, "m3", 30)));
  expect(points(await run(NOON + MIN))["ai_tools.claude_code.tokens"]).toBe(10);
  expect((await run(NOON + 2 * MIN)).points).toEqual([]); // the service started again in the same interval
  appendFileSync(log, lines(claude(NOON + 40 * MIN, "m4", 40)));
  const late = await run(NOON + 2 * HOUR + 7);
  expect(late.points).toContainEqual({ key: "ai_tools.claude_code.tokens", ts: NOON + 2 * HOUR - FIVE, value: 90 });
});

test("a line written after the run that should have seen it is not lost", async () => {
  const { claudeLog, run } = machine();
  const log = claudeLog("a.jsonl");
  put(log, lines(claude(NOON - 60, "m1", 10)));
  await run(NOON);
  appendFileSync(log, lines(claude(NOON - 1, "m2", 20)));
  expect(points(await run(NOON + FIVE))["ai_tools.claude_code.tokens"]).toBe(20);
});

test("a session whose question and first answer lie in two runs counts once", async () => {
  const { claudeLog, run } = machine();
  const log = claudeLog("a.jsonl");
  put(log, lines(prompt(NOON - 5)));
  expect(points(await run(NOON))["ai_tools.claude_code.sessions"]).toBe(0);
  appendFileSync(log, lines(claude(NOON + 5, "m1")));
  expect(points(await run(NOON + FIVE))["ai_tools.claude_code.sessions"]).toBe(1);
  appendFileSync(log, lines(claude(NOON + 5 + FIVE, "m2")));
  expect(points(await run(NOON + 2 * FIVE))["ai_tools.claude_code.sessions"]).toBe(0);
});

test("a log that rested for a day goes on without counting its old part again", async () => {
  const { claudeLog, run } = machine();
  const log = claudeLog("a.jsonl");
  put(log, lines(claude(NOON - 60, "m1", 10)), NOON);
  await run(NOON);
  for (let at = NOON + FIVE; at < NOON + 3 * HOUR; at += FIVE) await run(at);
  put(log, lines(claude(NOON - 60, "m1", 10), claude(NOON + 3 * HOUR + 5, "m2", 20)), NOON + 3 * HOUR + 5);
  expect(points(await run(NOON + 3 * HOUR + FIVE))).toEqual({ "ai_tools.claude_code.sessions": 0, "ai_tools.claude_code.tokens": 20 });
});

test("usage has this week and last week by local Mondays, and older logs are not in it", async () => {
  const { claudeLog, codexLog, run } = machine();
  const monday = Date.UTC(2026, 11, 21, 5) / 1000; // 0:00 in New York
  put(claudeLog("a.jsonl"), lines(claude(monday - 8 * DAY, "older", 1000), claude(monday - 7 * DAY, "m1", 10), claude(monday - 1, "m2", 20), claude(monday, "m3", 40)));
  put(claudeLog("b.jsonl"), lines(claude(monday + HOUR, "m4", 100)));
  put(codexLog("r.jsonl"), lines(meta(monday - HOUR), tokens(monday - HOUR, 5, 5), tokens(monday + HOUR, 6, 11)));
  const first = await run(NOON);
  expect(doc(first, "ai_tools.usage")).toEqual({
    week_start: "2026-12-21",
    claude_code: { this_week: { sessions: 1, tokens: 140 }, last_week: { sessions: 0, tokens: 30 } },
    codex: { this_week: { sessions: 0, tokens: 6 }, last_week: { sessions: 1, tokens: 5 } },
  });
  // The first run sends only the last full interval as points: the week would look like five minutes of work.
  expect(Object.values(points(first))).toEqual([0, 0, 0, 0]);

  const nextWeek = await run(NOON + 7 * DAY);
  expect(doc(nextWeek, "ai_tools.usage")).toMatchObject({ week_start: "2026-12-28", claude_code: { this_week: { sessions: 0, tokens: 0 }, last_week: { sessions: 1, tokens: 140 } } });
});

const day = (date: string, claude_code?: [number, number], codex?: [number, number]) => {
  const count = ([sessions, tokens]: [number, number]) => ({ sessions, tokens });
  return { date, ...(claude_code && { claude_code: count(claude_code) }), ...(codex && { codex: count(codex) }) };
};

test("by_day has the last 30 local days at the first run, and nothing before the oldest log of a tool", async () => {
  const { claudeLog, codexLog, run } = machine();
  const today = Date.UTC(2026, 11, 23, 5) / 1000; // 0:00 in New York
  put(claudeLog("a.jsonl"), lines(claude(today - 29 * DAY - 1, "older", 1000), claude(today - 29 * DAY, "m1", 10), claude(today - 1, "m2", 20), claude(today, "m3", 40)));
  put(claudeLog("b.jsonl"), lines(claude(today - DAY, "m4", 100)));
  put(codexLog("r.jsonl"), lines(meta(today - 2 * DAY), tokens(today - 2 * DAY, 5, 5), tokens(today + HOUR, 6, 11)));
  const first = await run(NOON);
  const { days } = doc(first, "ai_tools.by_day");
  expect(days).toHaveLength(30);
  expect([days[0], days[1], ...days.slice(-3)]).toEqual([
    day("2026-11-24", [0, 10]), day("2026-11-25", [0, 0]), day("2026-12-21", [0, 0], [1, 5]), day("2026-12-22", [1, 120], [0, 0]), day("2026-12-23", [0, 40], [0, 6]),
  ]);

  // The days move on. That a day had nothing stays known, also when the oldest log is no longer among them
  put(claudeLog("c.jsonl"), lines(claude(NOON + 9 * DAY - 60, "m5", 7)));
  const later = doc(await run(NOON + 9 * DAY), "ai_tools.by_day").days;
  expect(later).toHaveLength(30);
  expect([later[0], later.at(-1)]).toEqual([day("2026-12-03", [0, 0]), day("2027-01-01", [1, 7], [0, 0])]);
});

test("by_day begins with the oldest log, and is not sent without one", async () => {
  const { home, claudeLog, run } = machine();
  mkdirSync(join(home, ".claude/projects"), { recursive: true });
  expect(doc(await run(NOON), "ai_tools.by_day")).toBeUndefined();
  put(claudeLog("a.jsonl"), lines(claude(NOON + 60, "m1", 10)));
  expect(doc(await run(NOON + FIVE), "ai_tools.by_day")).toEqual({ days: [day("2026-12-23", [1, 10])] });
});

test("a line from before the 30 days shows that the days after it had nothing", async () => {
  const { claudeLog, run } = machine();
  put(claudeLog("a.jsonl"), lines(claude(NOON - 40 * DAY, "m1", 1000), claude(NOON - 60, "m2", 10)));
  const { days } = doc(await run(NOON), "ai_tools.by_day");
  expect(days).toHaveLength(30);
  expect([days[0], days.at(-1)]).toEqual([day("2026-11-24", [0, 0]), day("2026-12-23", [0, 10])]);
});

test("a log that rests since before the 30 days shows the same, and a later run claims nothing about the days it does not count", async () => {
  const { claudeLog, codexLog, run } = machine();
  put(claudeLog("a.jsonl"), lines(claude(NOON - 40 * DAY, "m1", 1000)), NOON - 40 * DAY);
  put(codexLog("empty.jsonl"), "");
  const { days } = doc(await run(NOON), "ai_tools.by_day");
  expect([days.length, days[0]]).toEqual([30, day("2026-11-24", [0, 0])]);
  // Somebody brings an old log back while the runner runs
  put(codexLog("r.jsonl"), lines(meta(NOON - 2 * DAY), tokens(NOON - 2 * DAY, 5, 5), tokens(NOON + 60, 7, 12)));
  expect(doc(await run(NOON + FIVE), "ai_tools.by_day").days.slice(-2)).toEqual([day("2026-12-22", [0, 0]), day("2026-12-23", [0, 0], [0, 7])]);
});

test("all accounts of a tool count, and a folder with two names or a copy of a log counts once", async () => {
  const { home, claudeLog, codexLog, run } = machine();
  const work = (name: string) => join(home, ".claude-work/projects/-made-up-secret-folder", name);
  put(claudeLog("a.jsonl"), lines(claude(NOON - 90, "m1", 10)), NOON - 90);
  put(work("b.jsonl"), lines(claude(NOON - 80, "m2", 20)));
  put(work("a.jsonl"), lines(claude(NOON - 90, "m1", 10), claude(NOON - 70, "m3", 40))); // the same session went on in the other account
  const session = lines(meta(NOON - 60), tokens(NOON - 50, 10, 10));
  put(codexLog("r.jsonl"), session, NOON - 50);
  put(join(home, ".codex-backup/sessions/2026/12/23/r.jsonl"), session);
  mkdirSync(join(home, ".codex4"));
  symlinkSync(join(home, ".codex/sessions"), join(home, ".codex4/sessions"));
  symlinkSync(join(home, "nowhere"), join(home, ".codex5"));
  put(join(home, ".claude.json"), "{}");
  expect(points(await run(NOON))).toEqual({ "ai_tools.claude_code.sessions": 2, "ai_tools.claude_code.tokens": 70, "ai_tools.codex.sessions": 1, "ai_tools.codex.tokens": 10 });

  appendFileSync(work("b.jsonl"), lines(claude(NOON + 60, "m4", 80)));
  expect(points(await run(NOON + FIVE))).toEqual({ "ai_tools.claude_code.sessions": 0, "ai_tools.claude_code.tokens": 80, "ai_tools.codex.sessions": 0, "ai_tools.codex.tokens": 0 });
});

test("Codex: of copies in two accounts each event counts once, whichever copy goes on, also in both", async () => {
  const { home, codexLog, run } = machine();
  const [one, two] = [codexLog("r.jsonl"), join(home, ".codex2/sessions/2026/12/23/r.jsonl")];
  const session = lines(meta(NOON - 60), tokens(NOON - 50, 10, 10));
  put(one, session, NOON - 50);
  put(two, session, NOON - 40);
  let now = NOON;
  const next = async () => {
    const { "ai_tools.codex.sessions": sessions, "ai_tools.codex.tokens": count } = points(await run(now));
    now += FIVE;
    return [sessions, count];
  };
  const goOn = (log: string, last: number, total: number) => {
    appendFileSync(log, lines(tokens(now - 60, last, total)));
    utimesSync(log, now - 60, now - 60);
  };
  expect(await next()).toEqual([1, 10]);
  goOn(one, 5, 15); // the copy that was the older one
  expect(await next()).toEqual([0, 5]);
  goOn(two, 7, 17); // now they are not the same any more
  expect(await next()).toEqual([0, 7]);
  goOn(one, 1, 16);
  goOn(two, 2, 19);
  expect(await next()).toEqual([0, 3]);
  const whole = readFileSync(one, "utf8");
  rmSync(one);
  expect(await next()).toEqual([0, 0]);
  put(one, session, now - 60); // comes back as it was at first, and then whole
  expect(await next()).toEqual([0, 0]);
  put(one, whole, now - 60);
  expect(await next()).toEqual([0, 0]);
  expect(doc(await run(now), "ai_tools.by_day").days.at(-1)).toEqual(day("2026-12-23", undefined, [1, 25]));
});

test("Claude Code: a session that went on in two accounts counts once, with the answers of both", async () => {
  const { home, claudeLog, run } = machine();
  const [one, two] = [claudeLog("a.jsonl"), join(home, ".claude2/projects/-made-up-secret-folder/a.jsonl")];
  put(one, lines(claude(NOON - 90, "m1", 10), claude(NOON - 60, "m2", 20)));
  put(two, lines(claude(NOON - 90, "m1", 10), claude(NOON - 50, "m3", 40)));
  expect(points(await run(NOON))).toEqual({ "ai_tools.claude_code.sessions": 1, "ai_tools.claude_code.tokens": 70 });
  appendFileSync(one, lines(claude(NOON + 60, "m4", 80)));
  expect(points(await run(NOON + FIVE))).toEqual({ "ai_tools.claude_code.sessions": 0, "ai_tools.claude_code.tokens": 80 });
});

test("after an update a copy in a second account is no reason to send again what 0.1.1 had sent", async () => {
  const { home, codexLog } = machine();
  const [one, two] = [codexLog("r.jsonl"), join(home, ".codex2/sessions/2026/12/23/r.jsonl")];
  const seen = lines(meta(NOON - 90), tokens(NOON - 60, 10, 10));
  put(one, seen, NOON - 60);
  put(two, seen + lines(tokens(NOON + 60, 5, 15)), NOON + 60);
  const memory = { weeks: {}, ids: {}, logs: { [one]: { at: Buffer.byteLength(seen), begun: true, total: 10 } } };
  const next = check("ai_tools", await aiTools({ home }).collect(runAt(NOON + FIVE, { since: NOON, memory })));
  expect(points(next)).toEqual({ "ai_tools.codex.sessions": 0, "ai_tools.codex.tokens": 5 });
  expect(doc(next, "ai_tools.by_day").days.at(-1)).toEqual(day("2026-12-23", undefined, [1, 15]));
});

test("after an update the 30 days are read with the next interval, and no point is sent twice or lost", async () => {
  const { home, claudeLog } = machine();
  const log = claudeLog("a.jsonl");
  const seen = lines(claude(NOON - 20 * DAY, "m1", 1000), claude(NOON - 60, "m2", 10));
  // "late" is of the interval before the update, and was written after the run that should have seen it
  put(log, seen + lines("broken", claude(NOON - 1, "late", 7), claude(NOON + 60, "m3", 20)));
  // What 0.1.1 and older left behind
  const memory = { weeks: { "2026-12-21": { claude_code: { sessions: 0, tokens: 10 } } }, ids: { m2: NOON - 60 }, logs: { [log]: { at: Buffer.byteLength(seen), begun: true } } };
  const collect = async (now: number) => check("ai_tools", await aiTools({ home }).collect(runAt(now, { slot: now - (now % FIVE), since: NOON, memory })));
  expect(await collect(NOON + MIN)).toEqual({}); // the interval was sent before the update, and the memory stays
  const next = await collect(NOON + FIVE);
  expect(next.points).toEqual([
    { key: "ai_tools.claude_code.sessions", ts: NOON, value: 0 },
    { key: "ai_tools.claude_code.tokens", ts: NOON, value: 27 },
  ]);
  expect(next.note).toContain("1 line ");
  expect(doc(next, "ai_tools.by_day").days).toHaveLength(21);
  expect(doc(next, "ai_tools.by_day").days.at(-1)).toEqual(day("2026-12-23", [0, 37]));
  expect(doc(next, "ai_tools.usage").claude_code.this_week.tokens).toBe(37);
});

test("an account that shows up later is filled in backwards once, no line counts twice, and no point is sent again", async () => {
  const { home, claudeLog, codexLog, run } = machine();
  put(claudeLog("a.jsonl"), lines(claude(NOON - 3 * DAY, "m1", 100), claude(NOON - 60, "m2", 10)), NOON - 60);
  put(codexLog("r.jsonl"), lines(meta(NOON - 60), tokens(NOON - 50, 10, 10)));
  const gone = claudeLog("gone.jsonl");
  put(gone, lines(claude(NOON - DAY, "g1", 1000)));
  await run(NOON);
  await run(NOON + FIVE);
  rmSync(gone); // what was counted stays, also when a tool cleans up its logs

  // The new account began as a copy of the first one, in a folder that is read before it
  put(join(home, ".claude-work/projects/-made-up-secret-folder/a.jsonl"), lines(claude(NOON - 3 * DAY, "m1", 100), claude(NOON - 2 * DAY, "w1", 40), claude(NOON - 60, "m2", 10), claude(NOON + FIVE + 10, "w2", 7)));
  put(join(home, ".codex-a/sessions/2026/12/23/r.jsonl"), lines(meta(NOON - 60), tokens(NOON - 50, 10, 10)));
  put(join(home, ".codex-a/sessions/2026/12/20/q.jsonl"), lines(meta(NOON - 3 * DAY), tokens(NOON - 3 * DAY, 5, 5)));
  const next = await run(NOON + 2 * FIVE);
  expect(points(next)).toEqual({ "ai_tools.claude_code.sessions": 0, "ai_tools.claude_code.tokens": 7, "ai_tools.codex.sessions": 0, "ai_tools.codex.tokens": 0 });
  const days = [day("2026-12-20", [1, 100], [1, 5]), day("2026-12-21", [0, 40], [0, 0]), day("2026-12-22", [1, 1000], [0, 0]), day("2026-12-23", [0, 17], [1, 10])];
  expect(doc(next, "ai_tools.by_day").days).toEqual(days);
  const later = await run(NOON + 3 * FIVE);
  expect(Object.values(points(later))).toEqual([0, 0, 0, 0]);
  expect(doc(later, "ai_tools.by_day").days).toEqual(days);
});

test("an account folder that is still empty is filled in backwards when its logs are copied into it", async () => {
  const { home, claudeLog, run } = machine();
  put(claudeLog("a.jsonl"), lines(claude(NOON - 60, "m1", 10)));
  await run(NOON);
  const folder = join(home, ".claude-work/projects/-made-up-secret-folder");
  mkdirSync(folder, { recursive: true });
  await run(NOON + FIVE);
  put(join(folder, "b.jsonl"), lines(claude(NOON - 2 * DAY, "w1", 40)));
  expect(doc(await run(NOON + 2 * FIVE), "ai_tools.by_day").days).toEqual([day("2026-12-21", [1, 40]), day("2026-12-22", [0, 0]), day("2026-12-23", [1, 10])]);
});

test("after an update from 0.1.4 the days that an account brought too late are filled in, and no point is sent again", async () => {
  const { home, claudeLog } = machine();
  const work = join(home, ".claude2/projects/-made-up-secret-folder/b.jsonl");
  put(claudeLog("a.jsonl"), lines(claude(NOON - DAY, "m1", 100), claude(NOON - 60, "m2", 10)));
  put(work, lines(claude(NOON - 2 * DAY, "w1", 40), claude(NOON - 50, "w2", 20)));
  const size = (path: string) => readFileSync(path).length;
  // As 0.1.4 left it: it saw the second account only after its first run
  const memory = { days: { "2026-12-22": { claude_code: { sessions: 1, tokens: 100 } }, "2026-12-23": { claude_code: { sessions: 1, tokens: 30 } } }, first: { claude_code: "2026-12-22" }, ids: { m2: NOON - 60, w2: NOON - 50, "b.jsonl": NOON - 50 }, logs: { [claudeLog("a.jsonl")]: { at: size(claudeLog("a.jsonl")), begun: true }, [work]: { at: size(work), begun: true } } };
  const next = check("ai_tools", await aiTools({ home }).collect(runAt(NOON + FIVE, { since: NOON, memory })));
  expect(points(next)).toEqual({ "ai_tools.claude_code.sessions": 0, "ai_tools.claude_code.tokens": 0 });
  expect(doc(next, "ai_tools.by_day").days).toEqual([day("2026-12-21", [1, 40]), day("2026-12-22", [1, 100]), day("2026-12-23", [1, 30])]);
});

test("a session that goes on while all 30 days are read again: its new tokens are in the points, and it is no new session", async () => {
  const { home, claudeLog, run } = machine();
  const log = claudeLog("a.jsonl");
  put(log, lines(claude(NOON - 15 * MIN, "m1", 10)));
  const { folders: _, ...memory } = (await run(NOON)).memory as any; // as 0.1.4 leaves it
  appendFileSync(log, lines(claude(NOON + 60, "m2", 5000)));
  const updated = check("ai_tools", await aiTools({ home }).collect(runAt(NOON + FIVE, { since: NOON, memory })));
  expect(points(updated)).toEqual({ "ai_tools.claude_code.sessions": 0, "ai_tools.claude_code.tokens": 5000 });
  await run(NOON + FIVE);

  // The same with an account that shows up later and holds a copy of the session, which goes on in both
  put(join(home, ".claude-work/projects/-made-up-secret-folder/a.jsonl"), readFileSync(log, "utf8") + lines(claude(NOON + FIVE + 70, "m4", 30)));
  appendFileSync(log, lines(claude(NOON + FIVE + 60, "m3", 7)));
  const next = await run(NOON + 2 * FIVE);
  expect(points(next)).toEqual({ "ai_tools.claude_code.sessions": 0, "ai_tools.claude_code.tokens": 37 });
  expect(doc(next, "ai_tools.by_day").days.at(-1)).toEqual(day("2026-12-23", [1, 5047]));
});

test("a weekly percentage comes only from a log that holds a weekly limit, and ends when the limit starts again", async () => {
  const { claudeLog, codexLog, run } = machine();
  put(claudeLog("a.jsonl"), lines(claude(NOON - 80, "m1")));
  const log = codexLog("r.jsonl");
  put(log, lines(meta(NOON - 90), tokens(NOON - 80, 1, 1, { primary: { used_percent: 70, window_minutes: 300, resets_at: NOON + HOUR } })));
  const usage = async (at: number) => doc(await run(at), "ai_tools.usage");
  expect(JSON.stringify(await usage(NOON))).not.toContain("limit");

  appendFileSync(log, lines(tokens(NOON + 1, 1, 2, weekly(41, NOON + HOUR)), tokens(NOON + 2, 1, 3, weekly(42.5, NOON + HOUR)), tokens(NOON + 3, 1, 4, { ...weekly(99, NOON + HOUR), limit_id: "another_model" })));
  const now = await usage(NOON + FIVE);
  expect(now.codex.weekly_limit).toEqual({ used_pct: 42.5, resets_at: NOON + HOUR });
  expect(now.claude_code.weekly_limit).toBeUndefined();
  expect((await usage(NOON + 2 * FIVE)).codex.weekly_limit.used_pct).toBe(42.5);
  expect((await usage(NOON + HOUR)).codex.weekly_limit).toBeUndefined();
});

test("a line that cannot be read is skipped and counted", async () => {
  const { claudeLog, codexLog, run } = machine();
  put(claudeLog("a.jsonl"), lines("not JSON", '{"type":"assistant","message":{"id":', "", { type: "assistant", timestamp: "yesterday", message: { id: "m0", usage: {} } }, "[1]", claude(NOON - 80, "m1", 10)));
  put(codexLog("r.jsonl"), lines(meta(NOON - 90), '{"payload":{"type":"token_count"', tokens(NOON - 80, 5, 5)));
  const result = await run(NOON);
  expect(points(result)).toMatchObject({ "ai_tools.claude_code.tokens": 10, "ai_tools.codex.tokens": 5 });
  expect(result.note).toContain("5 lines");
});

test("a line that is still being written is read when it is whole", async () => {
  const { claudeLog, run } = machine();
  const log = claudeLog("a.jsonl");
  const text = lines(claude(NOON - 5, "m1", 10));
  put(log, text.slice(0, 80));
  const first = await run(NOON);
  expect([points(first)["ai_tools.claude_code.tokens"], first.note?.includes("line")]).toEqual([0, false]);
  appendFileSync(log, text.slice(80));
  expect(points(await run(NOON + FIVE))["ai_tools.claude_code.tokens"]).toBe(10);
});

test("lines longer than one read, and a log that became shorter", async () => {
  const { claudeLog, run } = machine();
  const log = claudeLog("a.jsonl");
  put(log, lines({ ...prompt(NOON - 90), big: "x".repeat(3_000_000) }, claude(NOON - 80, "m1", 10), { ...prompt(NOON - 70), big: "é".repeat(1_000_000) }, claude(NOON - 60, "m2", 20)));
  expect(points(await run(NOON))["ai_tools.claude_code.tokens"]).toBe(30);
  put(log, lines(claude(NOON + 5, "m3", 40)));
  expect(points(await run(NOON + FIVE))["ai_tools.claude_code.tokens"]).toBe(40);
});

test("one log that may not be read does not stop the others", async () => {
  const { claudeLog, run } = machine();
  put(claudeLog("a.jsonl"), lines(claude(NOON - 80, "m1", 10)));
  put(claudeLog("b.jsonl"), lines(claude(NOON - 80, "m2", 20)));
  chmodSync(claudeLog("b.jsonl"), 0);
  const result = await run(NOON);
  expect(points(result)["ai_tools.claude_code.tokens"]).toBe(10);
  expect(result.note).toContain("1 log");
});

test("no prompt, answer, file name or folder name is sent", async () => {
  const { claudeLog, codexLog, run } = machine();
  put(claudeLog("secret-name.jsonl"), lines(prompt(NOON - 90), claude(NOON - 80, "secret-id")));
  put(codexLog("secret-name.jsonl"), lines(meta(NOON - 90), tokens(NOON - 80, 5, 5)));
  const { memory: _, ...sent } = await run(NOON);
  expect(JSON.stringify(sent)).not.toMatch(/secret|made-up/);
});

test("the files with the tools' sign-in are never opened, also not through a link", async () => {
  const { home, claudeLog, codexLog } = machine();
  const signIn = [".claude/.credentials.json", ".claude-work/.credentials.json", ".claude.json", ".codex/auth.json", ".config/gh/hosts.yml"].map((f) => join(home, f));
  for (const file of signIn) put(file, '{"token":"made-up"}\n');
  put(claudeLog("a.jsonl"), lines(claude(NOON - 80, "m1")));
  put(codexLog("r.jsonl"), lines(meta(NOON - 90)));
  const work = join(home, ".claude-work/projects/p/w.jsonl");
  put(work, lines(claude(NOON - 80, "m2")));
  symlinkSync(signIn[1], join(home, ".claude-work/projects/p/link.jsonl"));
  symlinkSync(signIn[0], claudeLog("link.jsonl"));
  symlinkSync(join(home, ".codex"), join(home, ".codex/sessions/link"));
  put(join(home, ".codex/more.jsonl"), "{}\n");
  symlinkSync(join(home, ".codex/auth.json"), codexLog("link.jsonl"));

  const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "record-opens.ts")], { env: { PATH: process.env.PATH, HOME: home }, stderr: "inherit" });
  const opened: string[] = JSON.parse(child.stdout.toString());
  expect(opened).toContain(claudeLog("a.jsonl"));
  expect(opened).toContain(work);
  expect(opened).toContain(codexLog("r.jsonl"));
  expect(opened).toContain("/usr/bin/true"); // the record sees programs too
  expect(opened.filter((path) => signIn.includes(path) || /link|more/.test(path))).toEqual([]);
});
