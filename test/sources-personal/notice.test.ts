// The weekly notice, and what the service sends of a calendar while its text is turned on and off.
import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE, FakeServer } from "../../scripts/fake-server";
import { run } from "../../src/run";
import type { Source } from "../../src/sources";
import { calendar } from "../../src/sources/calendar";
import { notifier, type Notify } from "../../src/sources/notice";
import type { RunProgram } from "../../src/sources/program";
import { State } from "../../src/state";
import { FakeClock, newHome } from "../core/helpers";

setDefaultTimeout(20_000);
const noSandbox = { ready: async () => "None in this test.", run: () => Promise.reject() };
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const WEEK = 7 * DAY;

const still = (name: string): Source => ({ name, everySec: 86_400, onByDefault: false, usage: "", hasContent: true, collect: async () => ({}) });

function machine(sources: Source[], on: string[], { seen = "seen" as Awaited<ReturnType<Notify>> } = {}) {
  const clock = new FakeClock();
  const server = new FakeServer(clock);
  const state = new State(join(newHome(), ".vindu"));
  const shown: { at: number; text: string }[] = [];
  const answer = { now: seen };
  const set = (name: string, change: object) => {
    const config = state.config();
    config.sources[name] = { ...(config.sources[name] ?? { on: true, onSeq: 1, content: false, options: { gws: "/opt/bin/gws" } }), ...change };
    state.writeConfig(config);
  };
  const pair = (id: string) => {
    state.writeTokens({ device: id, main: FAKE.main });
    state.writeConfig({ ...state.config(), device: { id, name: FAKE.name, email: FAKE.email } });
  };
  for (const name of on) set(name, {});
  pair(FAKE.deviceId);
  const stop = new AbortController();
  onTestFinished(() => stop.abort());
  const notify: Notify = async (text) => (shown.push({ at: clock.now(), text }), answer.now);
  const start = () => void run({ state, sources, clock, random: () => 1, fetch: (url, init) => server.fetch(new Request(url, init)), notify, signal: stop.signal, sandbox: noSandbox });
  const log = () => { const file = join(state.dir, "log/vindu.log"); return existsSync(file) ? readFileSync(file, "utf8") : ""; };
  /** A long time: two minutes that the runner lives through, the rest at once, as in sleep. Every minute of a week would take minutes here. */
  const pass = async (ms: number) => {
    await clock.advance(MIN);
    clock.jump(ms - 2 * MIN);
    await clock.advance(MIN);
  };
  return { clock, server, state, shown, answer, set, pair, start, log, pass };
}

test("while a personal source is on, a notice once a week with the names of what is on and nothing else", async () => {
  const m = machine([still("machine"), still("calendar"), still("unread"), still("mail")], ["machine", "calendar", "unread"]);
  m.set("calendar", { content: true });
  m.set("unread", { on: false });
  m.start();
  const began = m.clock.now();
  await m.pass(WEEK - MIN);
  expect(m.shown).toEqual([]);
  await m.clock.advance(2 * MIN);
  expect(m.shown).toHaveLength(1);
  expect(m.shown[0].at - began).toBeGreaterThanOrEqual(WEEK - MIN);
  expect(m.shown[0].text).toContain("\n\n    calendar, with text\n\n");
  expect(m.shown[0].text).not.toMatch(/machine\n|unread|mail|\d/);
  m.set("mail", {});
  await m.pass(WEEK + MIN);
  expect(m.shown).toHaveLength(2);
  expect(m.shown[1].text).toContain("\n\n    calendar, with text\n    mail\n\n");
  // Off is the only way to stop it
  m.set("calendar", { on: false });
  m.set("mail", { on: false });
  await m.pass(2 * WEEK);
  expect(m.shown).toHaveLength(2);
});

test("no personal source, no notice; text of any source counts as personal", async () => {
  const m = machine([still("machine")], ["machine"]);
  m.start();
  await m.pass(2 * WEEK);
  expect(m.shown).toEqual([]);
  m.set("machine", { content: true });
  await m.pass(WEEK + 2 * MIN);
  expect(m.shown).toHaveLength(1);
});

test("a source whose data was deleted on the board sends nothing, so it is not named", async () => {
  const m = machine([still("calendar"), still("unread")], ["calendar", "unread"]);
  m.state.writeRun({ sources: { calendar: { blockedSeq: 1 } } });
  m.start();
  await m.pass(WEEK + MIN);
  expect(m.shown.map(({ text }) => /calendar|unread/g.exec(text)?.[0])).toEqual(["unread"]);
});

test("a machine that was asleep or off for weeks shows it once, soon after", async () => {
  const m = machine([still("unread")], ["unread"]);
  m.start();
  await m.pass(5 * WEEK);
  await m.clock.advance(5 * MIN);
  expect(m.shown).toHaveLength(1);
});

test("one that nobody closed, and one that was stopped with the runner, come again; without a screen the names go to the log", async () => {
  const m = machine([still("unread")], ["unread"], { seen: "open" });
  m.start();
  await m.pass(WEEK + MIN);
  await m.clock.advance(2 * MIN);
  expect(m.shown.length).toBeGreaterThan(1);
  m.answer.now = "no_screen";
  await m.clock.advance(MIN);
  const { length } = m.shown;
  expect(m.log().match(/This machine sends personal data: unread\./g)).toHaveLength(1);
  await m.pass(DAY);
  expect(m.shown).toHaveLength(length);
});

test("pairing again does not begin a new week", async () => {
  const m = machine([still("unread")], ["unread"]);
  m.start();
  await m.pass(4 * DAY);
  m.pair("device-2");
  await m.pass(4 * DAY);
  expect(m.shown).toHaveLength(1);
});

test("the dialog of macOS gets the text as text, a Linux desktop a notification, and a machine without one says so", async () => {
  const calls: { command: string[]; limitSec?: number }[] = [];
  const answers = [{ ended: "exit", code: 0 }, { ended: "exit", code: 0 }, { ended: "not_started", code: null }, { ended: "exit", code: 1 }, { ended: "time", code: null }] as const;
  const fake: RunProgram = async (command, limits) => (calls.push({ command, limitSec: limits?.limitSec }), { out: "", err: "", ...answers[calls.length - 1] });
  const { signal } = new AbortController();
  const say = (platform: NodeJS.Platform) => notifier({ platform, run: fake })('say "hi"', signal);
  expect([await say("darwin"), await say("linux"), await say("linux"), await say("linux"), await say("darwin")]).toEqual(["seen", "seen", "no_screen", "no_screen", "open"]);
  expect(calls[0].command[0]).toBe("/usr/bin/osascript");
  expect(calls[0].command.at(-1)).toBe('say "hi"');
  expect(calls[0].command.slice(0, -1).join(" ")).not.toMatch(/hi|tell application/); // another program would need a permission
  expect(calls[1].command).toEqual(["notify-send", "--urgency=critical", "vindu", 'say "hi"']);
});

test("the service sends a title only between content on and content off", async () => {
  const gws: RunProgram = async () => ({ ended: "exit", code: 0, err: "", out: JSON.stringify({ items: [{ start: { dateTime: "2026-12-23T13:00:00Z" }, end: { dateTime: "2026-12-23T14:00:00Z" }, summary: "Dentist" }] }) });
  const m = machine([calendar({ run: gws })], ["calendar"]);
  const pushes = () => m.server.to("/push").map(({ body }) => body);
  m.start();
  await m.clock.advance(11 * MIN);
  expect(pushes().flatMap(({ points }) => points).map(({ value }) => value)).toEqual([1, 1, 1]);
  expect(JSON.stringify(m.server.requests)).not.toContain("Dentist");
  expect(pushes().flatMap(({ snapshots }) => snapshots)).toEqual([]);

  m.set("calendar", { content: true });
  await m.clock.advance(MIN);
  expect(pushes().at(-1).snapshots[0].doc.items).toMatchObject([{ title: "Dentist" }]);

  const before = pushes().length;
  m.set("calendar", { content: false });
  await m.clock.advance(6 * MIN);
  const after = pushes().slice(before);
  expect(after.length).toBeGreaterThan(0);
  expect(after.flatMap(({ snapshots }) => snapshots).map(({ doc }) => doc)).toEqual(after.map(() => ({ items: [] })));
  expect(JSON.stringify(after)).not.toContain("Dentist");
});

test("the commands: the password stays while the other source needs it, and status names what is personal", async () => {
  const home = newHome();
  const state = new State(join(home, ".vindu"));
  const vindu = async (command: string) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "cli.ts"), ...command.split(" ")], { env: { PATH: process.env.PATH, HOME: home }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([child.stdout.text(), child.stderr.text()]);
    return { code: await child.exited, text: out + err };
  };
  // Not paired, so nothing is called
  state.writeSecrets({ ICLOUD_PASSWORD: "made-up" });
  for (const name of ["calendar", "unread"]) expect((await vindu(`source on ${name} --icloud sam@example.com`)).code).toBe(0);
  expect((await vindu("content on unread")).text).toBe("unread has no text to send. It sends numbers only.\n");
  await vindu("content on calendar");
  expect((await vindu("content off calendar")).text).toContain("goes away at the next run");
  await vindu("content on calendar");
  expect((await vindu("status")).text).not.toContain("Personal data");
  const config = state.config();

  expect((await vindu("source remove calendar")).text).toBe("ICLOUD_PASSWORD stays on this machine, because unread uses it too.\ncalendar is off.\n");
  expect(state.secrets()).toEqual({ ICLOUD_PASSWORD: "made-up" });
  expect((await vindu("source remove unread")).text).toBe("unread is off.\n");
  expect(state.secrets()).toEqual({});

  // One that asks only Google needs no password of Apple
  state.writeSecrets({ ICLOUD_PASSWORD: "made-up" });
  state.writeConfig({ ...config, sources: { ...config.sources, unread: { ...config.sources.unread, options: { gws: "/opt/bin/gws" } } } });
  expect((await vindu("source remove calendar")).text).toBe("calendar is off.\n");
  expect(state.secrets()).toEqual({});

  state.writeTokens({ device: "1", main: FAKE.main });
  state.writeConfig({ ...config, device: { id: "1", name: "studio", email: "owner@example.com" } });
  const { text } = await vindu("status");
  expect(text).toContain("Personal data that is sent: calendar, with text; unread.");
  expect(text).toContain("iCloud, sam@example.com");
});
