import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { aiTools } from "../../src/sources/ai-tools";
import { newHome } from "../core/helpers";
import { DAY, doc, HOUR, MIN, NOON, points, put, runner } from "./helpers";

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
  const signIn = [".claude/.credentials.json", ".claude.json", ".codex/auth.json", ".config/gh/hosts.yml"].map((f) => join(home, f));
  for (const file of signIn) put(file, '{"token":"made-up"}\n');
  put(claudeLog("a.jsonl"), lines(claude(NOON - 80, "m1")));
  put(codexLog("r.jsonl"), lines(meta(NOON - 90)));
  symlinkSync(signIn[0], claudeLog("link.jsonl"));
  symlinkSync(join(home, ".codex"), join(home, ".codex/sessions/link"));
  put(join(home, ".codex/more.jsonl"), "{}\n");
  symlinkSync(signIn[2], codexLog("link.jsonl"));

  const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "record-opens.ts")], { env: { PATH: process.env.PATH, HOME: home }, stderr: "inherit" });
  const opened: string[] = JSON.parse(child.stdout.toString());
  expect(opened).toContain(claudeLog("a.jsonl"));
  expect(opened).toContain(codexLog("r.jsonl"));
  expect(opened).toContain("/usr/bin/true"); // the record sees programs too
  expect(opened.filter((path) => signIn.includes(path) || /link|more/.test(path))).toEqual([]);
});
