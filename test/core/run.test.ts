import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { FAKE, FakeServer, type Recorded } from "../../scripts/fake-server";
import type { Fetch } from "../../src/client";
import { LIMITS } from "../../src/protocol";
import { type Parts, preview, run } from "../../src/run";
import { SourceProblem, type Collected, type Run, type Source } from "../../src/sources";
import { script } from "../../src/sources/script";
import { accountOf, State } from "../../src/state";
import { FakeClock, newHome, settle } from "./helpers";

setDefaultTimeout(60_000); // some tests go through thousands of steps, and this machine may be busy

const noSandbox = { ready: async () => "None in this test.", run: () => Promise.reject() };
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

/** One number per run, under "<name>.value". */
function counter(name: string, more: Partial<Source> = {}): Source & { runs: Run[] } {
  const runs: Run[] = [];
  return {
    name,
    everySec: 60,
    onByDefault: true,
    usage: `vindu source on ${name}`,
    runs,
    async collect(r) {
      runs.push(r);
      return { definitions: [{ key: `${name}.value`, type: "series" }], points: [{ key: `${name}.value`, ts: r.now, value: runs.length }] };
    },
    ...more,
  };
}

/** A count, and with content on also a text. */
const calendar = () =>
  counter("calendar", {
    hasContent: true,
    async collect({ now, content }): Promise<Collected> {
      const count: Collected = { definitions: [{ key: "calendar.count", type: "series" }], points: [{ key: "calendar.count", ts: now, value: 1 }] };
      if (!content) return count;
      return { definitions: [...count.definitions!, { key: "calendar.events", type: "latest", class: "content" }], points: count.points, snapshots: [{ key: "calendar.events", ts: now, doc: { title: "Dentist" } }] };
    },
  });

/** A paired machine whose sources are on, a fake server and a clock that stands still. */
function machine({ sources = [counter("machine")] as Source[], paired = true, random = (): number => 1 } = {}) {
  const clock = new FakeClock();
  const server = new FakeServer(clock);
  const state = new State(join(newHome(), ".vindu"));
  let offline = false;
  let loseAnswers = 0;
  const fetch: Fetch = async (url, init) => {
    if (offline) throw new Error("no network");
    const aborted = new Promise<never>((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    const response = await Promise.race([server.fetch(new Request(url, init)), aborted]);
    if (url.endsWith("/push") && loseAnswers-- > 0) throw new Error("connection lost");
    return response;
  };
  const pair = (id = FAKE.deviceId, email = FAKE.email, accountId: string | undefined = FAKE.accountId) => {
    state.writeTokens({ device: id, main: FAKE.main });
    state.writeConfig({ ...state.config(), device: { id, name: FAKE.name, email, accountId } });
  };
  const set = (name: string, change: object) => {
    const config = state.config();
    config.sources[name] = { ...(config.sources[name] ?? { on: true, onSeq: 1, content: false }), ...change };
    state.writeConfig(config);
  };
  if (paired) {
    for (const { name } of sources) set(name, {});
    pair();
  }
  const stop = new AbortController();
  /** `at` is another folder with settings: a copy of this machine. */
  const start = (at = state, more: Partial<Parts> = {}) => void run({ state: at, sources, clock, random, fetch, signal: stop.signal, sandbox: noSandbox, ...more });
  const pushes = () => server.to("/push");
  return {
    clock, server, state, start, stop, pair, set, pushes,
    seconds: () => Math.floor(clock.now() / SEC),
    deleteOnBoard: (source: string, onSeq = state.config().sources[source].onSeq) => server.fetch(new Request(`https://x/api/v1/sources/${FAKE.name}/${source}?onSeq=${onSeq}`, { method: "DELETE", headers: { authorization: `Bearer ${FAKE.main}` } })),
    points: () => pushes().flatMap((r) => r.body.points),
    offline: (value: boolean) => void (offline = value),
    loseAnswers: (n: number) => void (loseAnswers = n),
    log: () => { const f = join(state.dir, "log/vindu.log"); return existsSync(f) ? readFileSync(f, "utf8") : ""; },
  };
}
const gaps = (requests: Recorded[]) => requests.slice(1).map((r, i) => r.at - requests[i].at);

describe("from pairing to the board", () => {
  test("waits for the settings, then sends the first sample at once", async () => {
    const m = machine({ paired: false });
    m.start();
    await m.clock.advance(HOUR);
    expect(m.server.requests).toEqual([]);
    expect(existsSync(m.state.dir)).toBe(false);

    m.set("machine", {});
    m.pair();
    await m.clock.advance(5 * SEC);
    expect(m.points()).toHaveLength(1);
    expect(m.points()[0].ts % 60).toBe(0);
    expect(m.server.requests.every((r) => r.token === FAKE.main)).toBe(true);
  });

  // "vindu pair" writes tokens.json and then config.json, and can stop between them
  test("a new token never goes out under the settings of the pairing before", async () => {
    const m = machine();
    m.state.writeTokens({ device: "device-2", main: "vdd_of-another-server" });
    m.start();
    await m.clock.advance(HOUR);
    expect(m.server.requests).toEqual([]);
    m.pair("device-2"); // typed again, now to its end
    await m.clock.advance(5 * SEC);
    expect(m.points()).toHaveLength(1);
  });

  test("nor when both servers gave the machine the same id", async () => {
    const m = machine();
    m.state.writeTokens({ device: FAKE.deviceId, server: "https://other.example.com", main: "vdd_of-another-server" });
    m.start();
    await m.clock.advance(HOUR);
    expect(m.server.requests).toEqual([]);
    m.state.writeTokens({ device: FAKE.deviceId, server: m.state.config().server, main: FAKE.main });
    await m.clock.advance(5 * SEC);
    expect(m.points()).toHaveLength(1);
  });

  test("one point a minute, no minute skipped", async () => {
    const m = machine();
    m.start();
    await m.clock.advance(10 * MIN);
    const minutes = m.points().map((p) => p.ts / 60);
    expect(minutes).toEqual(minutes.map((_, i) => minutes[0] + i));
    expect(minutes).toHaveLength(11);
  });

  test("reports its sources, and asks again after each quiet 25 seconds", async () => {
    const m = machine({ sources: [counter("machine"), counter("git")] });
    m.set("git", { on: false, onSeq: 3 });
    m.start();
    await m.clock.advance(2 * MIN);
    const calls = m.server.to("/runner/next");
    expect(calls[0].body.sources).toEqual([
      { name: "machine", state: "on", content: false, onSeq: 1 },
      { name: "git", state: "off", content: false, onSeq: 3 },
    ]);
    expect(calls[0].body.items).toEqual([]);
    expect(gaps(calls).every((s) => s >= LIMITS.longPollSec && s <= LIMITS.longPollSec + 1)).toBe(true);
  });

  test("a server that answers at once is not asked in a tight loop, and a command is ignored", async () => {
    const m = machine();
    m.server.reply("/runner/next", 200, { commands: [{ id: "1", kind: "remove_item", itemId: "2", name: "x", sha256: "ab", expiresAt: 9e9 }] });
    m.start();
    await m.clock.advance(10 * SEC);
    expect(m.server.to("/runner/next").length).toBeLessThanOrEqual(11);
  });
});

describe("settings", () => {
  test("a changed setting ends the open call within 5 seconds and is reported", async () => {
    const m = machine({ sources: [counter("machine"), counter("git")] });
    m.set("git", { on: false });
    m.start();
    await m.clock.advance(10 * SEC);
    m.set("git", { on: true, onSeq: 2 });
    await m.clock.advance(5 * SEC);
    expect(m.server.to("/runner/next").at(-1)!.body.sources[1]).toEqual({ name: "git", state: "on", content: false, onSeq: 2 });
    expect(m.points().some((p) => p.key === "git.value")).toBe(true);
  });

  test("a source that is turned off stops, and what it had not sent is thrown away", async () => {
    const m = machine();
    m.start();
    await m.clock.advance(MIN);
    m.offline(true);
    await m.clock.advance(5 * MIN);
    const before = m.points().length;
    m.set("machine", { on: false });
    await m.clock.advance(5 * SEC);
    m.offline(false);
    await m.clock.advance(10 * MIN);
    expect(m.points()).toHaveLength(before);
  });

  test("text that was not sent yet is thrown away when content is turned off", async () => {
    const m = machine({ sources: [calendar()] });
    m.set("calendar", { content: true });
    m.offline(true);
    m.start();
    await m.clock.advance(2 * MIN);
    m.set("calendar", { content: false });
    await m.clock.advance(5 * SEC);
    m.offline(false);
    await m.clock.advance(6 * MIN);
    expect(m.points().length).toBeGreaterThan(5);
    expect(JSON.stringify(m.pushes().map((p) => p.body))).not.toContain("events");
  });

  // The server keeps the newest document only and skips one that is not newer, so the text would stay on the board.
  test("content turned off within the same minute: the document without text is newer and is sent", async () => {
    const day = counter("day", {
      hasContent: true,
      collect: async ({ now, content }) => ({
        definitions: [{ key: "day.events", type: "latest" }, { key: "day.count", type: "series" }],
        points: [{ key: "day.count", ts: now, value: 1 }],
        snapshots: [{ key: "day.events", ts: now, doc: content ? { title: "Dentist" } : {} }],
      }),
    });
    const m = machine({ sources: [day] }); // 12:00:20
    m.set("day", { content: true });
    m.start();
    await m.clock.advance(5 * SEC);
    m.set("day", { content: false });
    await m.clock.advance(10 * SEC);
    const sent = m.pushes().flatMap((r) => r.body.snapshots);
    expect(sent.map((s) => s.doc)).toEqual([{ title: "Dentist" }, {}]);
    expect(sent[1].ts).toBeGreaterThan(sent[0].ts);
    expect(sent[1].ts).toBeLessThanOrEqual(m.clock.now() / SEC);
    expect(new Set(m.points().map((p) => p.ts % 60))).toEqual(new Set([0]));
  });

  test("text turned off within one clock second: the document without it is still newer", async () => {
    const day = counter("day", {
      hasContent: true,
      collect: async ({ now, content }) => ({ definitions: [{ key: "day.events", type: "latest" }], snapshots: [{ key: "day.events", ts: now, doc: content ? { title: "Dentist" } : {} }] }),
    });
    const m = machine({ sources: [day] });
    m.set("day", { content: true });
    const real = m.clock.now;
    const second = real();
    m.clock.now = () => second + (real() % SEC); // the seconds stand still, the timers go on
    m.start();
    await m.clock.advance(5 * SEC);
    m.set("day", { content: false });
    await m.clock.advance(10 * SEC);
    const sent = m.pushes().flatMap((r) => r.body.snapshots);
    expect(sent.map((s) => s.doc)).toEqual([{ title: "Dentist" }, {}]);
    expect(sent[1].ts).toBe(sent[0].ts + 1);
  });

  test("a clock that was a day ahead: after its correction a document has the right time again", async () => {
    const m = machine({ sources: [counter("day", { collect: async ({ now }) => ({ definitions: [{ key: "day.events", type: "latest" }], snapshots: [{ key: "day.events", ts: now, doc: {} }] }) })] });
    m.start();
    await m.clock.advance(MIN);
    m.clock.jump(-24 * HOUR);
    await m.clock.advance(2 * MIN);
    const sent = m.pushes().at(-1)!;
    expect(sent.at - sent.body.snapshots[0].ts).toBeWithin(0, 5);
  });

  // Turned off and on within 2 seconds, or turned on with other options, shows only as a higher onSeq.
  test("a source that is turned on again sends nothing from before, also when its data was deleted meanwhile", async () => {
    const source = counter("git");
    const m = machine({ sources: [source] });
    m.start();
    await m.clock.advance(MIN);
    const sent = m.points().length;
    m.offline(true);
    await m.clock.advance(3 * HOUR);
    await m.deleteOnBoard("git");
    const old = source.runs.length;
    await m.clock.advance(SEC);
    m.set("git", { onSeq: m.seconds(), options: { folders: ["/b"] } });
    await m.clock.advance(5 * SEC);
    m.offline(false);
    await m.clock.advance(10 * MIN);
    const after = m.points().slice(sent);
    expect(after.length).toBeGreaterThan(5);
    expect(after.filter((p) => p.value <= old)).toEqual([]);
  });

  test("after a new pairing nothing from before it is sent", async () => {
    const source = counter("machine");
    const m = machine({ sources: [source] });
    m.offline(true);
    m.start();
    await m.clock.advance(10 * MIN);
    const old = source.runs.length;
    m.pair("device-2");
    await m.clock.advance(5 * SEC);
    m.offline(false);
    await m.clock.advance(10 * MIN);
    expect(m.points().length).toBeGreaterThan(5);
    expect(m.points().filter((p) => p.value <= old)).toEqual([]);
  });

  for (const [what, change, gone] of [["content", { content: false }, "calendar.events"], ["the source", { on: false }, "calendar."]] as const) {
    test(`${what} turned off a second before a push is due: that push has nothing of it`, async () => {
      const m = machine({ sources: [counter("machine"), calendar()] });
      m.set("calendar", { content: true });
      m.start();
      await m.clock.advance(41 * SEC); // 12:01:01: collected at 12:01:00, sent at 12:01:02
      const before = m.pushes().length;
      m.set("calendar", change);
      await m.clock.advance(5 * SEC);
      const after = m.pushes().slice(before);
      expect(after.length).toBeGreaterThan(0);
      expect(JSON.stringify(after.map((p) => p.body))).not.toContain(gone);
    });
  }

  test("a new secret starts the source that reads it, and it gets no other", async () => {
    const source = counter("stripe", { secrets: ["STRIPE_KEY"], everySec: 3600 });
    const m = machine({ sources: [source] });
    m.start();
    await m.clock.advance(10 * SEC);
    expect(source.runs.map((r) => r.secrets)).toEqual([{}]);
    m.state.writeSecrets({ STRIPE_KEY: "made-up", OTHER: "made-up-too" });
    await m.clock.advance(5 * SEC);
    expect(source.runs.map((r) => r.secrets)).toEqual([{}, { STRIPE_KEY: "made-up" }]);
  });

  test("settings that cannot be read change nothing", async () => {
    const m = machine();
    m.start();
    await m.clock.advance(10 * SEC);
    await Bun.write(join(m.state.dir, "config.json"), "{ half");
    await m.clock.advance(3 * MIN);
    expect(m.points()).toHaveLength(4);
  });

  test("after uninstall it is quiet and leaves no file", async () => {
    const m = machine();
    m.start();
    await m.clock.advance(MIN);
    rmSync(m.state.dir, { recursive: true });
    await m.clock.advance(5 * SEC);
    const before = m.server.requests.length;
    await m.clock.advance(HOUR);
    expect(m.server.requests).toHaveLength(before);
    expect(existsSync(m.state.dir)).toBe(false);
  });
});

describe("sources", () => {
  test("a slow and a broken source do not hold up the others", async () => {
    const m = machine({
      sources: [
        counter("machine"),
        counter("slow", { collect: () => new Promise(() => {}) }),
        counter("broken", { collect: async () => { throw new TypeError("secret-value"); } }),
        counter("closed", { collect: async () => { throw new SourceProblem("permission_needed", "The key was refused."); } }),
      ],
    });
    m.start();
    await m.clock.advance(3 * MIN);
    expect(m.points()).toHaveLength(4);
    const states = Object.fromEntries(m.server.to("/runner/next").at(-1)!.body.sources.map((s: any) => [s.name, s.state]));
    expect(states).toEqual({ machine: "on", slow: "on", broken: "error", closed: "permission_needed" });
    expect(m.state.run().sources.closed.reason).toBe("The key was refused.");
    // The text of an unexpected error can hold anything, so it goes nowhere.
    expect(JSON.stringify(m.state.run()) + m.log()).not.toContain("secret-value");
    expect(m.log().match(/broken/g)).toHaveLength(1);
  });

  test.each([
    ["definition", ({ now }: Run): Collected => ({ definitions: [{ key: "big.value", type: "series", label: "private-text".repeat(30_000) }], points: [{ key: "big.value", ts: now, value: 1 }] })],
    ["document", ({ now }: Run): Collected => ({ definitions: [{ key: "big.doc", type: "latest" }], snapshots: [{ key: "big.doc", ts: now, doc: { text: "private-text".repeat(30_000) } }] })],
  ])("a %s that fits in no push is left out, and the source says so for as long as it is there", async (_what, large) => {
    let isLarge = true;
    let own: SourceProblem | undefined;
    const collect = async (run: Run): Promise<Collected> => {
      const small: Collected = { definitions: [{ key: "big.small", type: "series" }], points: [{ key: "big.small", ts: run.now, value: 2 }] };
      const more: Collected = isLarge ? large(run) : {};
      return { definitions: [...small.definitions!, ...(more.definitions ?? [])], points: [...small.points!, ...(more.points ?? [])], snapshots: more.snapshots, problem: own };
    };
    const sources = [counter("machine"), counter("big", { collect })];
    const m = machine({ sources });
    const WHY = "A definition or a document is larger than one push may be (256 KB), so it is left out. The rest is sent.";
    m.start();
    for (let i = 0; i < 2; i++) {
      await m.clock.advance(2 * MIN);
      expect(m.state.run().sources.big).toMatchObject({ state: "error", reason: WHY });
    }
    expect(m.log().match(/big: /g)).toHaveLength(1);
    expect(m.log() + JSON.stringify(m.state.run())).not.toContain("private-text");
    expect(m.state.run().sources.machine.state).toBe("on");
    expect(m.points().filter(({ key }) => key === "big.small").length).toBeGreaterThan(3);
    expect(m.points().filter(({ key }) => key === "big.value")).toEqual([]);
    // "vindu preview" says it before anything is sent
    expect((await preview({ sources, config: m.state.config(), secrets: {}, memory: {}, clock: m.clock })).said.big).toBe(WHY);

    own = new SourceProblem("permission_needed", "Its own words.");
    await m.clock.advance(MIN);
    expect(m.state.run().sources.big).toMatchObject({ state: "permission_needed", reason: `Its own words. ${WHY}` });

    own = undefined;
    isLarge = false;
    await m.clock.advance(MIN);
    expect(m.state.run().sources.big.state).toBe("on");
    expect(m.state.run().sources.big.reason).toBeUndefined();
  });

  test.each([
    ["for a push", LIMITS.pushBytes - 6],
    ["for the board", LIMITS.docBytes + 200],
  ])("a script's document that is too large %s is an error also in the minutes between two runs of the script", async (_what, bytes) => {
    let isLarge = true;
    const print = (text: string) => JSON.stringify({
      definitions: [{ key: "list", type: "latest" }, { key: "count", type: "series" }],
      points: [{ key: "count", ts: Date.UTC(2026, 11, 23, 12) / 1000, value: 1 }],
      snapshots: [{ key: "list", ts: 1, doc: { text } }],
    });
    const out = () => print(isLarge ? "x".repeat(bytes - print("").length) : "small");
    const m = machine({ sources: [script({ run: async () => ({ ended: "exit", code: 0, out: out(), err: "" }) })] });
    m.set("script", { options: { scripts: [{ name: "books", path: "/made/up", everyMin: 15 }] } });
    m.start();
    for (let minute = 1; minute < 30; minute++) {
      await m.clock.advance(MIN);
      const { state, reason } = m.state.run().sources.script;
      expect([minute, state, reason]).toEqual([minute, "error", 'The script "books" printed a document larger than 64 KB, so it is left out. The rest is sent.']);
    }
    expect(m.log().match(/script: /g)).toHaveLength(1);
    expect(m.points().map(({ key }) => key)).toContain("script.books.count");
    expect(m.pushes().flatMap((r) => r.body.snapshots)).toEqual([]);

    isLarge = false;
    await m.clock.advance(MIN);
    expect([m.state.run().sources.script.state, m.state.run().sources.script.reason]).toEqual(["on", undefined]);
    await m.clock.advance(MIN);
    expect(m.pushes().flatMap((r) => r.body.snapshots)).toMatchObject([{ key: "script.books.list", doc: { text: "small" } }]);
  });

  test("a run knows the time of the last one that worked, also after a restart, and gets its memory back", async () => {
    let fail = false;
    const seen: Run[] = [];
    const source = counter("git", {
      everySec: 900,
      async collect(r) {
        seen.push(r);
        if (fail) throw new Error("no");
        return { memory: { n: (r.memory?.n ?? 0) + 1 } };
      },
    });
    const m = machine({ sources: [source] }); // 12:00:20
    m.start();
    await m.clock.advance(15 * MIN);
    fail = true;
    await m.clock.advance(15 * MIN);
    fail = false;
    await m.clock.advance(15 * MIN);
    m.stop.abort();
    const noon = Date.UTC(2026, 11, 23, 12) / 1000;
    const minutes = (t?: number) => t && (t - noon) / 60;
    expect(seen.map((r) => [minutes(r.now), minutes(r.slot), minutes(r.since), r.memory?.n])).toEqual([
      [0, 0, undefined, undefined],
      [15, 15, 0, 1],
      [30, 30, 15, 2],
      [45, 45, 15, 2],
    ]);
    void run({ state: m.state, sources: [source], clock: m.clock, random: () => 1, fetch: () => Promise.reject(new Error()), signal: new AbortController().signal, sandbox: noSandbox });
    await m.clock.advance(1 * SEC);
    expect([minutes(seen.at(-1)!.since), seen.at(-1)!.memory.n]).toEqual([45, 3]);
  });
});

describe("answers of the server", () => {
  test("401: no more calls, and pairing again starts it again without a restart", async () => {
    const m = machine();
    m.start();
    await m.clock.advance(MIN);
    m.server.reply("/runner/next", 401, undefined, 1);
    await m.clock.advance(MIN);
    const before = m.server.requests.length;
    await m.clock.advance(2 * HOUR);
    expect(m.server.requests).toHaveLength(before);
    expect(m.state.run().removed).toBe(true);
    expect(m.state.run().lastError!.text).toContain("removed");

    m.pair("device-2");
    await m.clock.advance(5 * SEC);
    expect(m.server.requests.length).toBeGreaterThan(before);
    expect(m.state.run().removed).toBeUndefined();
  });

  for (const [what, id, email, isKept, accountId] of [
    ["the same account", "device-2", FAKE.email, true, FAKE.accountId],
    ["another account", "device-2", "other@example.com", false, "account-2"],
    ["another account with the same address", "device-2", FAKE.email, false, "account-2"],
    ["another account with the same id, as a copy of a server can give it", FAKE.deviceId, "other@example.com", false, "account-2"],
  ] as const)
    test(`paired again with ${what}: unsent numbers are dropped, and what a source remembers ${isKept ? "stays" : "too"}`, async () => {
      const seen: Run[] = [];
      const m = machine({ sources: [counter("git", { collect: async (r) => (seen.push(r), { definitions: [{ key: "git.value", type: "series" }], points: [{ key: "git.value", ts: r.now, value: 1 }], memory: "not sent yet" }) })] });
      m.server.reply("/push", 503);
      m.start();
      await m.clock.advance(10 * MIN);
      const [before, asked, runs] = [m.clock.now() / SEC, m.server.requests.length, seen.length];
      expect(seen.at(-1)!.memory).toBe("not sent yet");
      m.set("git", { onSeq: 2 });
      m.pair(id, email, accountId);
      m.server.recover();
      await m.clock.advance(2 * MIN);
      expect(seen[runs].memory).toBe(isKept ? "not sent yet" : undefined);
      expect(seen[runs].since).toBeUndefined();
      const points = m.server.requests.slice(asked).flatMap(({ path, body }) => (path === "/push" ? body.points : []));
      expect(points.length).toBeGreaterThan(0);
      for (const { ts } of points) expect(ts).toBeGreaterThanOrEqual(Math.floor(before / 60) * 60);
    });

  test("401 is remembered over a restart", async () => {
    const m = machine();
    m.server.reply("/push", 401);
    m.start();
    await m.clock.advance(MIN);
    m.stop.abort();
    await settle();
    const before = m.server.requests.length;
    void run({ state: m.state, sources: [], clock: m.clock, random: () => 1, fetch: () => { throw new Error("called"); }, signal: new AbortController().signal, sandbox: noSandbox });
    await m.clock.advance(HOUR);
    expect(m.server.requests).toHaveLength(before);
    expect(m.state.run().removed).toBe(true);
  });

  test("401 on a full disk: no more calls either", async () => {
    const m = machine();
    m.state.writeRun({ device: "device-0", removed: true, sources: {} }); // an earlier pairing, the last thing that was written
    m.state.writeRun = () => { throw new Error("ENOSPC"); };
    m.server.reply("/push", 401);
    m.server.reply("/runner/next", 401);
    m.server.onRequest = () => m.server.requests.length >= 200 && m.stop.abort(); // so that a loop without a wait ends
    m.start();
    await m.clock.advance(HOUR);
    expect(m.server.requests.length).toBeLessThanOrEqual(2);
    m.server.recover();
    m.pair("device-2");
    await m.clock.advance(5 * SEC);
    expect(m.points()).toHaveLength(1);
  });

  test("two copies of one machine do not end each other's open call for ever, and status says so", async () => {
    const m = machine();
    const copy = new State(join(newHome(), ".vindu"));
    copy.writeTokens(m.state.tokens()!);
    copy.writeConfig(m.state.config());
    m.start();
    m.start(copy);
    await m.clock.advance(10 * MIN);
    const calls = m.server.to("/runner/next").length;
    expect(calls).toBeGreaterThan(20);
    expect(calls).toBeLessThan(80);
    for (const state of [m.state, copy]) expect(state.run().lastError?.text).toContain("Another copy");
    expect(m.log().match(/Another copy/g)!.length).toBeLessThan(4);

    m.set("machine", { onSeq: 7 }); // a changed setting does not wait
    await m.clock.advance(5 * SEC);
    expect(m.server.to("/runner/next").some((r) => r.body.sources[0].onSeq === 7)).toBe(true);
  });

  test("402: again every 5 minutes, and nothing collected meanwhile is lost", async () => {
    const m = machine();
    m.server.reply("/push", 402);
    m.server.reply("/runner/next", 402);
    m.start();
    await m.clock.advance(2 * HOUR + MIN);
    for (const path of ["/push", "/runner/next"]) expect(gaps(m.server.to(path))).toEqual(Array(24).fill(300));
    expect(m.state.run().lastError!.text).toContain("subscription");
    // The owner pays. The board says that the machine is back within this time (LIMITS.unpaidWaitSec)
    m.server.recover();
    const paidAt = m.server.to("/runner/next").length;
    await m.clock.advance(5 * MIN);
    expect(m.server.to("/runner/next").length).toBeGreaterThan(paidAt);
    const sent = new Set(m.points().map((p) => p.ts));
    expect(sent.size).toBeGreaterThanOrEqual(126);
  });

  for (const [name, break_] of [
    ["429", (m) => m.server.reply("/push", 429)],
    ["500", (m) => m.server.reply("/push", 500)],
    ["503", (m) => m.server.reply("/push", 503)],
    ["404 of a proxy", (m) => m.server.reply("/push", 404, "<html>")],
    ["404 of our site", (m) => m.server.reply("/push", 404, { error: "x", code: "not_found" })],
    ["401 of a proxy", (m) => ["/push", "/runner/next"].forEach((path) => m.server.reply(path, 401, "<html>"))],
    ["401 with a code that is not ours", (m) => m.server.reply("/push", 401, { error: "x", code: "unauthorized" })],
    ["403", (m) => m.server.reply("/push", 403, { error: "x", code: "not_allowed" })],
    ["400 without our code", (m) => m.server.reply("/push", 400, "Bad Request")],
    ["a redirect", (m) => m.server.reply("/push", 301, undefined, Infinity, { location: "https://example.com/" })],
    ["a page that is not ours", (m) => m.server.reply("/push", 200, "<html>")],
  ] as [string, (m: ReturnType<typeof machine>) => void][]) {
    test(`${name}: waits 1 second, doubling up to 5 minutes, and keeps the points`, async () => {
      const m = machine();
      break_(m);
      m.start();
      await m.clock.advance(20 * MIN);
      const waits = gaps(m.pushes());
      expect(waits.slice(0, 10)).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 300]);
      expect(Math.max(...waits)).toBe(300);
      expect(m.server.requests.every((r) => r.method === "POST")).toBe(true);
      m.server.recover();
      await m.clock.advance(5 * MIN);
      expect(new Set(m.points().map((p) => p.ts)).size).toBeGreaterThanOrEqual(21);
    });
  }

  test("429 with a longer Retry-After waits that long", async () => {
    const m = machine();
    m.server.reply("/push", 429, undefined, 1, { "retry-after": "40" });
    m.start();
    await m.clock.advance(MIN);
    expect(gaps(m.pushes())[0]).toBe(40);
  });

  test("the waits are spread at random, never longer than the full wait and never under half of it", async () => {
    for (const [random, first] of [[0, 128], [0.5, 192], [1, 256]] as [number, number][]) {
      const m = machine({ random: () => random });
      m.server.reply("/runner/next", 500);
      m.start();
      await m.clock.advance(20 * MIN);
      const at = m.server.to("/runner/next").map((r) => r.at);
      expect(Math.abs(at[9] - at[8] - first)).toBeLessThanOrEqual(1);
    }
  });

  test("no network: up to 6 hours are kept and sent later, the oldest are dropped", async () => {
    const m = machine();
    m.start();
    await m.clock.advance(5 * SEC);
    m.offline(true);
    await m.clock.advance(8 * HOUR);
    m.offline(false);
    await m.clock.advance(5 * MIN);
    const minutes = [...new Set(m.points().map((p) => p.ts / 60))].sort((a, b) => a - b);
    const now = Math.floor(m.clock.now() / MIN);
    expect(minutes[1]).toBeGreaterThanOrEqual(now - 366);
    expect(minutes[1]).toBeLessThanOrEqual(now - 355);
    expect(minutes.slice(1)).toEqual(Array.from({ length: now - minutes[1] + 1 }, (_, i) => minutes[1] + i));
    expect(m.state.run().lastContact).toBeGreaterThan(now * 60 - 60);
  });

  test("a call that never ends counts as no network", async () => {
    const m = machine();
    const real = m.server.fetch.bind(m.server);
    m.server.fetch = async (request) => {
      const response = real(request);
      return request.url.endsWith("/push") && m.pushes().length < 2 ? new Promise(() => {}) : response;
    };
    m.start();
    await m.clock.advance(2 * MIN);
    expect(m.pushes().length).toBeGreaterThanOrEqual(3);
    expect(m.points()[1]).toEqual(m.points()[0]);
  });

  test("a push that our server calls wrong: that batch is dropped, the reason is in the log, the next one goes", async () => {
    const m = machine();
    m.server.reply("/push", 400, { error: "x", code: "bad_request" }, 1);
    m.start();
    await m.clock.advance(MIN + 5 * SEC);
    // The definition was in the dropped batch, so the server asks for it once more.
    expect(m.points().map((p) => p.value)).toEqual([1, 2, 2]);
    expect(m.pushes().at(-1)!.body.definitions).toHaveLength(1);
    expect(m.log()).toContain("400 bad_request");
    expect(m.log()).not.toContain("machine.value");
  });

  test("a resend after a lost answer has the same timestamps and is stored once", async () => {
    const m = machine();
    m.loseAnswers(1);
    m.start();
    await m.clock.advance(30 * SEC);
    const [first, second] = m.pushes();
    expect(second.body).toEqual(first.body);
  });

  test("unknown_key: definitions go again with the points", async () => {
    const m = machine();
    m.start();
    await m.clock.advance(10 * SEC);
    m.server.forgetKeys();
    await m.clock.advance(MIN);
    const last = m.pushes().at(-1)!.body;
    expect(last.definitions.map((d: any) => d.key)).toEqual(["machine.value"]);
    expect(last.points.map((p: any) => p.value)).toEqual([2]);
    expect(m.pushes()).toHaveLength(3);
  });

  test("a key without any definition is refused once, not for ever", async () => {
    const m = machine({ sources: [counter("machine", { everySec: 3600, collect: async ({ now }) => ({ points: [{ key: "machine.x", ts: now, value: 1 }] }) })] });
    m.start();
    await m.clock.advance(5 * MIN);
    expect(m.pushes()).toHaveLength(1);
    expect(m.state.run().sources.machine.refused).toBe("unknown_key");
  });

  test("source_off: that source stops and says why, the others go on, and turning it on again starts it", async () => {
    const m = machine({ sources: [counter("machine"), counter("git")] });
    m.start();
    await m.clock.advance(MIN);
    await m.deleteOnBoard("git");
    await m.clock.advance(2 * MIN);
    const sentGit = () => m.points().filter((p) => p.key === "git.value").length;
    const before = sentGit();
    await m.clock.advance(5 * MIN);
    expect(sentGit()).toBe(before);
    expect(m.points().filter((p) => p.key === "machine.value")).toHaveLength(9);
    expect(m.server.to("/runner/next").at(-1)!.body.sources[1].state).toBe("off");

    m.set("git", { onSeq: 2 }); // the clock of this machine is behind
    await m.clock.advance(MIN);
    expect(m.pushes().some((p) => p.body.sources.git === 2)).toBe(true);
    expect(m.state.run().sources.git).toMatchObject({ blockedSeq: 2, refused: "source_off" });

    const onSeq = m.seconds();
    m.set("git", { onSeq });
    await m.clock.advance(MIN);
    expect(m.server.to("/runner/next").at(-1)!.body.sources[1]).toEqual({ name: "git", state: "on", content: false, onSeq });
    expect(m.state.run().sources.git.refused).toBeUndefined();
    expect(m.pushes().at(-1)!.body.points.map((p: any) => p.key)).toContain("git.value");
  });

  test("a source that was deleted on the board stays off after a new pairing, until it is turned on again", async () => {
    const m = machine({ sources: [counter("machine"), counter("ai_tools")] });
    m.start();
    await m.clock.advance(MIN);
    await m.deleteOnBoard("ai_tools");
    await m.clock.advance(2 * MIN);
    expect(m.state.run().sources.ai_tools.blockedSeq).toBe(1);

    const before = m.server.requests.length;
    m.pair("device-2");
    await m.clock.advance(5 * MIN);
    const since = m.server.requests.slice(before);
    const reports = since.filter((r) => r.path === "/runner/next").map((r) => r.body.sources[1].state);
    expect(new Set(reports)).toEqual(new Set(["off"]));
    const pushes = since.filter((r) => r.path === "/push");
    expect(pushes.length).toBeGreaterThan(3);
    expect(JSON.stringify(pushes)).not.toContain("ai_tools");

    m.set("ai_tools", { onSeq: m.seconds() });
    await m.clock.advance(MIN);
    expect(m.server.to("/runner/next").at(-1)!.body.sources[1].state).toBe("on");
    expect(m.pushes().at(-1)!.body.points.map((p: any) => p.key)).toContain("ai_tools.value");
  });

  test("a deletion that saw an older onSeq than the last report is refused and deletes nothing", async () => {
    const m = machine();
    m.set("machine", { onSeq: 5 });
    m.start();
    await m.clock.advance(MIN);
    const answer = await m.deleteOnBoard("machine", 4);
    expect([answer.status, ((await answer.json()) as any).code]).toEqual([409, "changed"]);
    await m.clock.advance(2 * MIN);
    expect(m.state.run().sources.machine.refused).toBeUndefined();
    expect((await m.deleteOnBoard("machine")).status).toBe(200);
  });

  test("turned on again while an old push is under way: its source_off counts for the old data only, and the new data goes out", async () => {
    const source = counter("git");
    const m = machine({ sources: [source] });
    const answers: any[] = [];
    const real = m.server.fetch.bind(m.server);
    m.server.fetch = async (request) => {
      const response = await real(request);
      if (!request.url.endsWith("/push")) return response;
      answers.push(await response.clone().json());
      if (answers.length === 2) await m.clock.sleep(10 * SEC);
      return response;
    };
    m.start();
    await m.clock.advance(30 * SEC);
    await m.deleteOnBoard("git");
    await m.clock.advance(13 * SEC); // 12:01:03: collected at 12:01:00, sent at 12:01:02
    expect(answers[1].refused).toEqual([{ key: "git.value", reason: "source_off" }]);
    const onSeq = m.seconds();
    m.set("git", { onSeq });
    await m.clock.advance(5 * SEC);
    expect([source.runs.length, m.pushes().length]).toEqual([3, 2]); // the same minute is collected once more
    await m.clock.advance(5 * SEC);
    const { body } = m.pushes()[2];
    expect([body.sources, body.definitions.length, body.points.map((p: any) => p.value)]).toEqual([{ git: onSeq }, 1, [3]]);
    expect(body.points[0].ts).toBe(m.pushes()[1].body.points[0].ts);
    expect(answers[2]).toEqual({ accepted: 1, skipped: 0, refused: [] });
    const about = m.state.run().sources.git;
    expect([about.blockedSeq, about.refused]).toEqual([undefined, undefined]);
    await m.clock.advance(5 * MIN);
    expect(source.runs).toHaveLength(8);
    expect(m.pushes()).toHaveLength(8);
  });
});

describe("preview", () => {
  const usage = (): Source => ({
    ...counter("usage"),
    everySec: 300,
    collect: async ({ now, slot, since, options, secrets }) => ({
      definitions: [{ key: "usage.count", type: "series" }, { key: "usage.week", type: "latest", label: "By week" }],
      points: [{ key: "usage.count", ts: slot - 300, value: since ?? 7 }],
      snapshots: [{ key: "usage.week", ts: now, doc: { slot, options, has: Object.keys(secrets) } }],
      note: "All read.",
    }),
    secrets: ["USAGE_KEY"],
  });
  const failing = () => counter("failing", { collect: async () => { throw new Error("rk_made_up"); } });

  for (const content of [false, true]) {
    test(`gives what the first push of the service holds, with text ${content ? "on" : "off"}`, async () => {
      const sources = [counter("machine"), calendar(), usage(), failing()];
      const m = machine({ sources });
      m.set("calendar", { content, onSeq: 5 });
      m.set("usage", { options: { folders: ["/a"] } });
      m.state.writeSecrets({ USAGE_KEY: "made-up", OTHER: "made-up" });
      const files = readdirSync(m.state.dir);
      const { pushes, said } = await preview({ sources: [counter("machine"), calendar(), usage(), failing()], config: m.state.config(), secrets: m.state.secrets(), memory: {}, clock: m.clock });
      expect(m.server.requests).toEqual([]);
      expect(readdirSync(m.state.dir)).toEqual(files);
      expect(said).toMatchObject({ usage: "All read.", failing: "The source stopped with an unexpected error (Error)." });

      m.start();
      await m.clock.advance(5 * SEC);
      expect(m.pushes().map((r) => r.body)).toEqual(pushes);
      expect(pushes[0].snapshots).toHaveLength(content ? 2 : 1);
    });
  }

  test("more than one push holds comes as several, in the order of the service", async () => {
    const many = () => counter("many", { collect: async ({ now }) => ({ definitions: [{ key: "many.value", type: "series" }], points: Array.from({ length: LIMITS.pushPoints + 1 }, (_, i) => ({ key: "many.value", ts: now - i * 60, value: i })) }) });
    const m = machine({ sources: [many()] });
    const { pushes } = await preview({ sources: [many()], config: m.state.config(), secrets: {}, memory: {}, clock: m.clock });
    m.start();
    await m.clock.advance(5 * SEC);
    expect(pushes.map(({ points }) => points.length)).toEqual([LIMITS.pushPoints, 1]);
    expect(m.pushes().map((r) => r.body)).toEqual(pushes);
  });
});

test("a key that is replaced just before a run is still hidden, as the run got it", async () => {
  const hidden: unknown[] = [];
  const m: ReturnType<typeof machine> = machine({ sources: [counter("shop", { secrets: ["SHOP_KEY"], collect: async ({ secrets, hideKeys }) => {
    m.state.writeSecrets({ SHOP_KEY: "made-up-new" });
    hidden.push(hideKeys!().hide([secrets.SHOP_KEY, "made-up-new"]));
    return {};
  } })] });
  m.state.writeSecrets({ SHOP_KEY: "made-up-old" });
  m.start();
  await m.clock.advance(5 * SEC);
  expect(hidden[0]).toEqual(["[SHOP_KEY]", "[SHOP_KEY]"]);
});

describe("a script of a chat that waits for Add to board", () => {
  const WAITING = { code: "K7QM42XD", hash: "a".repeat(64), account: "" };
  const ADDED = { w: 6, h: 3, script: { name: "orders", hash: WAITING.hash, everyMin: 60 } };
  function chat({ exit = [0], more = {} }: { exit?: number[]; more?: object } = {}) {
    const m = machine();
    const started: string[][] = [];
    const program: Parts["program"] = async (command) => (started.push(command), { ended: "exit", code: exit[Math.min(started.length, exit.length) - 1], out: "why it\nfailed", err: "" });
    m.server.make = { code: "K7QM-42XD", machine: FAKE.name, keys: [] };
    m.state.addWaiting({ ...WAITING, account: accountOf(m.state.config())!, at: m.seconds(), ...more });
    m.start(m.state, { program, self: ["vindu"] });
    const asked = () => m.server.to("/runner/make").length;
    return { ...m, started, asked };
  }

  test("starts once, within seconds of the press, and then asks no more", async () => {
    const m = chat();
    await m.clock.advance(MIN);
    expect(m.started).toEqual([]);
    m.server.make!.added = ADDED;
    await m.clock.advance(6 * SEC);
    expect(m.started).toEqual([["vindu", "finish", "K7QM42XD", "--added"]]);
    const before = m.asked();
    await m.clock.advance(HOUR);
    expect([m.started.length, m.asked(), m.state.waitingScripts()]).toEqual([1, before, []]);
  });

  test("not another script than the one that waits here", async () => {
    const m = chat();
    m.server.make!.added = { ...ADDED, script: { ...ADDED.script, hash: "b".repeat(64) } };
    await m.clock.advance(MIN);
    expect(m.started).toEqual([]);
  });

  test("the added one starts also while a newer draft waits, once, and again when that one is added with the same script", async () => {
    const m = chat();
    Object.assign(m.server.make!, { added: ADDED, waiting: true });
    await m.clock.advance(10 * MIN);
    expect([m.started.length, m.state.waitingScripts().length]).toEqual([1, 1]);
    m.server.make!.waiting = undefined;
    await m.clock.advance(6 * SEC);
    expect([m.started.length, m.state.waitingScripts()]).toEqual([2, []]);
  });

  test("asks for the short answer, and longer and longer after a refusal", async () => {
    const m = chat();
    m.server.reply("/runner/make", 503);
    await m.clock.advance(10 * MIN);
    expect(m.server.to("/runner/make")[0].body).toEqual({ code: "K7QM42XD", brief: true });
    expect(m.asked()).toBeLessThan(15);
    m.server.recover();
    m.server.make!.added = ADDED;
    await m.clock.advance(6 * MIN);
    expect(m.started).toHaveLength(1);
  });

  test("tries three times, half a minute apart, says why in the log and stops", async () => {
    const m = chat({ exit: [1] });
    m.server.make!.added = ADDED;
    await m.clock.advance(HOUR);
    expect([m.started.length, m.state.waitingScripts()]).toEqual([3, []]);
    expect(m.log()).toContain("A script that was added is not started: why it failed");
  });

  test("asks less often after an hour, and forgets what is over, stopped or of another account", async () => {
    const ago = (hours: number) => ({ more: { at: Math.floor(new FakeClock().now() / 1000) - hours * 3600 } });
    const old = chat(ago(47));
    await old.clock.advance(10 * MIN);
    expect([19, 20, 21]).toContain(old.asked());
    const over = chat(ago(49));
    await over.clock.advance(MIN);
    expect([over.asked(), over.state.waitingScripts()]).toEqual([0, []]);
    const other = chat({ more: { account: "somebody else" } });
    await other.clock.advance(MIN);
    expect([other.asked(), other.state.waitingScripts()]).toEqual([0, []]);
    const stopped = chat();
    stopped.server.make = undefined;
    await stopped.clock.advance(MIN);
    expect([stopped.asked(), stopped.state.waitingScripts()]).toEqual([1, []]);
  });

  test("a 404 that is not from vindu forgets nothing", async () => {
    const m = chat();
    m.server.reply("/runner/make", 404, "<html>", 1);
    await m.clock.advance(6 * SEC);
    m.server.make!.added = ADDED;
    await m.clock.advance(6 * SEC);
    expect([m.asked(), m.started.length, m.state.waitingScripts()]).toEqual([2, 1, []]);
  });

  test("the same script added again and again has three tries each time, and no more", async () => {
    const m = chat({ exit: [0, 0, 0, 1] });
    m.server.make!.added = ADDED;
    const again = () => m.state.addWaiting({ ...WAITING, account: accountOf(m.state.config())!, at: m.seconds() });
    for (const _ of [1, 2, 3]) {
      await m.clock.advance(6 * SEC);
      again();
    }
    expect(m.started).toHaveLength(3);
    await m.clock.advance(HOUR);
    expect([m.started.length, m.state.waitingScripts()]).toEqual([6, []]);
  });

  test("a clock that was hours ahead does not stop it", async () => {
    const m = chat({ more: { at: Math.floor(new FakeClock().now() / 1000) - 2 * 3600 } });
    await m.clock.advance(6 * SEC);
    m.server.make!.added = ADDED;
    m.clock.jump(-5 * HOUR);
    await m.clock.advance(MIN);
    expect(m.started).toHaveLength(1);
  });

  test("of two drafts the added one starts, also when the server did not say that it has the newer. The newer one waits on", async () => {
    const m = chat();
    const newer = { ...WAITING, hash: "b".repeat(64), account: accountOf(m.state.config())!, at: m.seconds() + 1 };
    m.state.addWaiting(newer);
    m.server.make!.added = ADDED;
    await m.clock.advance(6 * SEC);
    expect([m.started.length, m.state.waitingScripts().map(({ hashes }) => hashes)]).toEqual([1, [[newer.hash]]]);
    m.server.make!.added = { ...ADDED, script: { ...ADDED.script, hash: newer.hash } };
    await m.clock.advance(6 * SEC);
    expect([m.started.length, m.state.waitingScripts()]).toEqual([2, []]);
  });
});
