import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE, FakeServer } from "../../scripts/fake-server";
import { readItems } from "../../src/items";
import type { Command, ItemReport } from "../../src/protocol";
import { run } from "../../src/run";
import { sandbox as builtIn, SHIPPED } from "../../src/sandbox";
import type { Source } from "../../src/sources";
import { State } from "../../src/state";
import { FakeClock, newHome } from "../core/helpers";
import { action, collector, FakeSandbox, item, remove, store } from "./helpers";

setDefaultTimeout(60_000);

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

const one = item("item-1", { ...collector, everySec: 600 }, "one");
const machineSource: Source = { name: "machine", everySec: 60, onByDefault: true, usage: "", collect: async ({ now }) => ({ definitions: [{ key: "machine.x", type: "series" }], points: [{ key: "machine.x", ts: now, value: 1 }] }) };

/** A paired machine with these approved items, a fake server, a fake sandbox and a clock that stands still. */
function machine(...approved: ReturnType<typeof item>[]) {
  const clock = new FakeClock();
  const server = new FakeServer(clock);
  const sandbox = new FakeSandbox();
  const state = new State(join(newHome(), ".vindu"));
  const seconds = () => Math.floor(clock.now() / SEC);
  state.writeTokens({ device: FAKE.deviceId, main: FAKE.main });
  state.writeConfig({ ...state.config(), device: { id: FAKE.deviceId, name: FAKE.name, email: FAKE.email }, sources: { machine: { on: true, onSeq: 1, content: false } } });
  let offline = false;
  const fetch = async (url: string, init: RequestInit) => {
    if (offline) throw new Error("no network");
    const aborted = new Promise<never>((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    return Promise.race([server.fetch(new Request(url, init)), aborted]);
  };
  const approve = (one: ReturnType<typeof item>) => (server.items.push({ ...one, state: "approved" }), store(state, one, seconds()));
  approved.forEach(approve);
  const print = (value: object) => void (sandbox.answer = () => ({ out: JSON.stringify(value) }));
  print({ points: [{ key: "reading_list.finished", ts: seconds(), value: 3 }] });
  let stop = new AbortController();
  return {
    clock, server, sandbox, state, seconds, approve, print,
    start: () => void run({ state, sources: [machineSource], clock, random: () => 1, fetch, signal: stop.signal, sandbox }),
    restart() {
      stop.abort();
      stop = new AbortController();
      this.start();
    },
    offline: (value: boolean) => void (offline = value),
    ran: () => sandbox.jobs.map(({ code }) => code),
    pushes: () => server.to("/push").map((r) => r.body).filter((body) => "reading_list" in body.sources),
    reports: (): ItemReport[][] => server.to("/runner/next").map((r) => r.body.items),
    lastReport: () => server.to("/runner/next").at(-1)!.body,
    items: () => readItems(state).map(({ id, state }) => `${id} ${state}`),
    copy: (id: string) => join(state.dir, "items", `${id}.txt`),
    log: () => readFileSync(join(state.dir, "log/vindu.log"), "utf8"),
  };
}
const removal = ({ id, name, sha256 }: ReturnType<typeof item>, expiresAt: number, more = {}): Command => ({ id: "command-1", kind: "remove_item", itemId: id, name, sha256, expiresAt, ...more });

describe("an approved collector", () => {
  test("runs at once and then on its schedule, and its data goes out with the types of the manifest", async () => {
    const m = machine(one);
    m.start();
    await m.clock.advance(5 * SEC);
    expect(m.sandbox.jobs).toEqual([{ code: "one", read: ["~/notes/books"], hosts: [], secrets: {} }]);
    expect(m.pushes()).toEqual([{
      definitions: expect.arrayContaining([{ key: "reading_list.finished", type: "series", unit: "count", intervalSec: 600 }, { key: "reading_list.now", type: "latest", intervalSec: 600 }]),
      points: expect.arrayContaining([{ key: "reading_list.finished", ts: expect.any(Number), value: 3 }]),
      snapshots: [],
      sources: expect.objectContaining({ reading_list: expect.any(Number) }),
    }]);
    await m.clock.advance(HOUR);
    expect(m.ran()).toHaveLength(7);
    expect(m.lastReport()).toMatchObject({ sandboxOk: true, items: [{ id: "item-1", name: "reading-list", sha256: one.sha256, state: "approved" }] });
    expect(m.lastReport().sources.map((s: { name: string }) => s.name)).toEqual(["machine"]);
    expect(m.state.run().sources.reading_list.lastRun).toBeGreaterThan(m.seconds() - 601);
  });

  test("gets the secrets it names and no other, and says what to type when one is gone", async () => {
    const m = machine(item("item-1", { ...collector, everySec: 60, secrets: ["SHOP_KEY"] }));
    m.state.writeSecrets({ SHOP_KEY: "made-up", STRIPE_KEY: "other" });
    m.start();
    await m.clock.advance(5 * SEC);
    expect(m.sandbox.jobs[0].secrets).toEqual({ SHOP_KEY: "made-up" });
    m.state.writeSecrets({ STRIPE_KEY: "other" });
    await m.clock.advance(5 * SEC);
    expect(m.sandbox.jobs).toHaveLength(1);
    expect(m.state.run().sources.reading_list.reason).toContain("vindu secret set SHOP_KEY");
  });

  test("only keys under output are sent. The others are noted, without their names", async () => {
    const m = machine(one);
    const ts = m.seconds();
    m.print({
      definitions: [{ key: "reading_list.finished", type: "series", label: "marked label" }],
      points: [{ key: "reading_list.finished", ts, value: 3 }, { key: "reading_list.marked", ts, value: 1 }, { key: "machine.marked", ts, value: 1 }, { key: "reading_list.now", ts, value: 1 }],
      snapshots: [{ key: "reading_list.now", ts, doc: { title: "x" } }, { key: "reading_list.marked", ts, doc: {} }],
    });
    m.start();
    await m.clock.advance(5 * SEC);
    const [push] = m.pushes();
    expect(push.points.filter((p: { key: string }) => p.key !== "machine.x")).toEqual([{ key: "reading_list.finished", ts, value: 3 }]);
    expect(push.snapshots).toEqual([{ key: "reading_list.now", ts: expect.any(Number), doc: { title: "x" } }]);
    expect(JSON.stringify(push)).not.toContain("marked");
    expect(m.log()).toContain("4 values");
    expect(m.log()).not.toContain("marked");
  });

  for (const [what, answer, says] of [
    ["a run that is too long", { ended: "time", code: null }, "30 seconds"],
    ["too much output", { ended: "size", code: null }, "256 KB"],
    ["an exit code", { code: 3 }, "exit code 3"],
    ["no JSON", { out: "secret words" }, "JSON"],
    ["a sandbox that does not start", { ended: "not_started", code: null }, "sandbox"],
  ] as const)
    test(`${what} is a problem of this item only`, async () => {
      const m = machine(one);
      m.sandbox.answer = () => answer;
      m.start();
      await m.clock.advance(2 * MIN);
      expect(m.pushes()).toEqual([]);
      expect(m.state.run().sources.reading_list.reason).toContain(says);
      expect(m.log()).not.toContain("secret words");
      expect(m.server.to("/push").length).toBeGreaterThan(1);
    });

  test("its error output is not in the log, because an ordinary error can quote a key", async () => {
    const key = "made-up/secret 123";
    const m = machine(item("item-1", { ...collector, everySec: 60, secrets: ["SHOP_KEY"] }));
    m.state.writeSecrets({ SHOP_KEY: key });
    const forms = [key, encodeURIComponent(key), btoa(key)];
    m.sandbox.answer = () => ({ code: 1, err: `TypeError: ECONNREFUSED path: "https://127.0.0.1:1/orders?key=${forms.join(" ")}"` });
    m.start();
    await m.clock.advance(2 * MIN);
    expect(m.log()).toContain("reading_list: The collector ended with exit code 1.");
    for (const text of [...forms, "ECONNREFUSED"]) expect(m.log() + JSON.stringify(m.state.run())).not.toContain(text);
  });

  test("one changed byte stops it, is reported, and the same text runs again after a new yes", async () => {
    const m = machine(one);
    m.start();
    await m.clock.advance(5 * SEC);
    writeFileSync(m.copy("item-1"), one.payload.replace("one", "onE"));
    await m.clock.advance(5 * SEC);
    expect(m.lastReport().items).toEqual([{ id: "item-1", name: "reading-list", sha256: one.sha256, state: "changed" }]);
    await m.clock.advance(HOUR);
    expect(m.ran()).toEqual(["one"]);
    store(m.state, one, m.seconds());
    await m.clock.advance(5 * SEC);
    expect(m.ran()).toEqual(["one", "one"]);
    expect(m.lastReport().items[0].state).toBe("approved");
  });

  test("the hash is worked out again right before a run, not only when the settings are read", async () => {
    const m = machine(one);
    m.start();
    await m.clock.advance(5 * SEC);
    const next = 600 - (m.seconds() % 600);
    await m.clock.advance((next - 0.5) * SEC);
    expect(m.ran()).toEqual(["one"]);
    rmSync(m.copy("item-1")); // half a second before it is due
    await m.clock.advance(600 * SEC);
    expect(m.ran()).toEqual(["one"]);
  });

  test("a new version that waits changes nothing, and after its yes only the new one runs", async () => {
    const m = machine(one);
    const two = item("item-2", { ...collector, everySec: 600, version: 2 }, "two");
    m.server.items.push(two);
    m.start();
    await m.clock.advance(HOUR);
    expect(new Set(m.ran())).toEqual(new Set(["one"]));
    m.sandbox.jobs.length = 0;
    m.approve(two);
    await m.clock.advance(HOUR);
    expect(new Set(m.ran())).toEqual(new Set(["two"]));
    expect(m.lastReport().items.map((i: ItemReport) => i.id)).toEqual(["item-2"]);
  });

  test("its data that was not sent yet does not go out after it was removed", async () => {
    const m = machine(one);
    m.offline(true);
    m.start();
    await m.clock.advance(MIN);
    remove(m.state, "reading-list");
    await m.clock.advance(5 * SEC);
    m.offline(false);
    await m.clock.advance(10 * MIN);
    expect(m.server.to("/push").length).toBeGreaterThan(0);
    expect(JSON.stringify(m.server.to("/push"))).not.toContain("reading_list");
  });

  test("after its data was deleted on the board it stops, until a new yes", async () => {
    const m = machine(one);
    m.start();
    await m.clock.advance(5 * SEC);
    await m.server.fetch(new Request(`https://x/api/v1/sources/${FAKE.name}/reading_list?onSeq=0`, { method: "DELETE", headers: { authorization: `Bearer ${FAKE.main}` } }));
    await m.clock.advance(10 * MIN);
    const runs = m.ran().length;
    await m.clock.advance(HOUR);
    expect(m.ran()).toHaveLength(runs);
    m.server.requests.length = 0;
    store(m.state, one, m.seconds());
    await m.clock.advance(5 * SEC);
    expect(m.ran()).toHaveLength(runs + 1);
    expect(m.pushes()[0].sources.reading_list).toBe(readItems(m.state)[0].approvedAt);
  });
});

describe("a yes counts for one account only", () => {
  for (const [what, account] of Object.entries({
    "another account": `${FAKE.email} (device-2) at https://www.vindu.day`,
    "another server": `${FAKE.email} (${FAKE.deviceId}) at http://localhost:3000`,
    "no account, as 0.1.0 and 0.1.1 stored it": undefined,
  }))
    test(`${what}: the item does not run and is not reported`, async () => {
      const m = machine(one);
      const file = join(m.state.dir, "items/item-1.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), account }));
      m.start();
      await m.clock.advance(20 * MIN);
      expect([m.ran(), m.pushes(), m.lastReport().items]).toEqual([[], [], []]);
    });

  // The settings are read before the items, and `vindu pair` and `vindu approve` can both work in between
  test("the runner still connected to the account before does not take the item of the new one", async () => {
    const m = machine(one);
    const other = item("item-2", { ...collector, version: 2 }, "two");
    m.start();
    await m.clock.advance(MIN);
    expect(m.ran()).toEqual(["one"]);
    const before = m.state.config();
    const config = { ...before, device: { ...before.device!, id: "device-2" } };
    m.state.writeConfig(config);
    store(m.state, other, m.seconds());
    m.state.config = () => before; // what it has read already
    await m.clock.advance(20 * MIN);
    expect(m.ran()).not.toContain("two");
    expect(m.lastReport().items.map(({ id }: { id: string }) => id)).toEqual(["item-1"]);
  });
});

describe("the sandbox", () => {
  test("until its check has passed no item runs, the report and the state say so, and other sources go on", async () => {
    const m = machine(one);
    const checked = Promise.withResolvers<string | undefined>();
    m.sandbox.ready = () => checked.promise;
    m.start();
    await m.clock.advance(2 * MIN);
    expect([m.ran(), m.lastReport().sandboxOk, m.state.run().sandbox]).toEqual([[], false, undefined]);
    expect(m.server.to("/push").length).toBeGreaterThan(1);
    checked.resolve(undefined);
    await m.clock.advance(5 * SEC);
    expect([m.ran(), m.lastReport().sandboxOk]).toEqual([["one"], true]);
  });

  test("a check that fails or breaks keeps items off, with its sentence", async () => {
    for (const ready of [async () => "The made-up tool is missing.", () => Promise.reject(new Error("secret"))]) {
      const m = machine(one);
      m.sandbox.ready = ready;
      m.start();
      await m.clock.advance(HOUR);
      expect([m.ran(), m.lastReport().sandboxOk]).toEqual([[], false]);
      expect(m.lastReport().items[0].state).toBe("approved");
      expect(m.state.run().sandbox!.problem).toMatch(/\.$/);
      expect(m.state.run().sandbox!.problem).not.toContain("secret");
    }
  });

  test("this version has none yet, so items are off everywhere", async () => {
    expect(await builtIn.ready()).toMatch(/\.$/);
  });

  test("a kind that this version does not run here is reported as unavailable, and the other kind keeps the sandbox ok", async () => {
    const m = machine(one, item("item-2", action));
    const here = SHIPPED[process.platform as "darwin" | "linux"];
    expect(here).toEqual({ collector: true, action: true });
    here.collector = false;
    try {
      m.start();
      await m.clock.advance(5 * SEC);
      expect([m.ran(), m.lastReport().sandboxOk, m.lastReport().items.map((i: ItemReport) => i.state)]).toEqual([[], true, ["unavailable", "approved"]]);
    } finally {
      here.collector = true;
    }
  });
});

describe("removing", () => {
  test("removed here while the server cannot be reached, over a restart: the first report that gets through says so, then it is forgotten", async () => {
    const m = machine(one);
    m.start();
    await m.clock.advance(5 * SEC);
    m.offline(true);
    remove(m.state, "reading-list");
    await m.clock.advance(MIN);
    m.restart();
    await m.clock.advance(MIN);
    expect([m.items(), m.ran()]).toEqual([["item-1 removed"], ["one"]]);
    m.server.requests.length = 0;
    m.offline(false);
    await m.clock.advance(10 * MIN);
    expect(m.reports()[0]).toEqual([{ id: "item-1", name: "reading-list", sha256: one.sha256, state: "removed" }]);
    expect(m.server.items).toEqual([]);
    expect([m.items(), m.lastReport().items]).toEqual([[], []]);
  });

  test("a report that was refused does not count as told", async () => {
    const m = machine(one);
    remove(m.state, "reading-list");
    m.server.reply("/runner/next", 402);
    m.start();
    await m.clock.advance(MIN);
    expect(m.items()).toEqual(["item-1 removed"]);
  });

  test("remove_item deletes the copy with this id and hash, and the same command twice does no harm", async () => {
    const m = machine(one, item("item-2", action));
    m.start();
    await m.clock.advance(5 * SEC);
    for (let i = 0; i < 2; i++) {
      m.server.send(removal(one, m.seconds() + 60));
      await m.clock.advance(5 * SEC);
      expect([m.items(), existsSync(m.copy("item-1"))]).toEqual([["item-2 approved"], false]);
    }
    await m.clock.advance(HOUR);
    expect(m.ran()).toEqual(["one"]);
  });

  test("a late one for an old item leaves the new one of the same name, and it runs on", async () => {
    const m = machine(one);
    const two = item("item-2", { ...collector, everySec: 600 }, "two");
    m.approve(two);
    m.start();
    await m.clock.advance(5 * SEC);
    m.server.send(removal(one, m.seconds() + 60));
    m.server.send(removal(two, m.seconds() + 60, { sha256: one.sha256 }));
    m.server.send(removal(two, m.seconds() + 60, { itemId: one.id }));
    await m.clock.advance(HOUR);
    expect([m.items(), new Set(m.ran()), m.ran().length]).toEqual([["item-2 approved"], new Set(["two"]), 7]);
  });

  test("one past its time is dropped, and so are run_action and anything unknown", async () => {
    const m = machine(one);
    m.start();
    await m.clock.advance(5 * SEC);
    m.server.send(removal(one, m.seconds() - 1));
    m.server.send(removal(one, m.seconds() + 60, { kind: "run_action" }));
    m.server.send(removal(one, m.seconds() + 60, { kind: "other" }));
    m.server.send({} as Command);
    m.server.send(null as unknown as Command);
    await m.clock.advance(MIN);
    expect(m.items()).toEqual(["item-1 approved"]);
    m.server.reply("/runner/next", 200, { commands: "none" }, 1);
    await m.clock.advance(2 * MIN);
    expect(m.lastReport().items).toHaveLength(1);
  });
});
