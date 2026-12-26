// A click on the board, from the command to the result, with a fake server, a clock that stands still and no real program.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { FAKE, FakeServer } from "../../scripts/fake-server";
import type { Command } from "../../src/protocol";
import { run } from "../../src/run";
import type { Limits, Output } from "../../src/sources/program";
import { accountOf, State } from "../../src/state";
import { FakeClock, newHome, settle } from "../core/helpers";
import { action, collector, FakeSandbox, item, remove, store } from "../items/helpers";

setDefaultTimeout(60_000);

const SEC = 1000;
const MIN = 60 * SEC;
const backup = item("item-1", action, "echo \"a  b\"\n# é");

/** A paired machine with this approved action. `started` answers instead of the server when the machine asks whether it may start. */
async function machine(approved = backup) {
  const clock = new FakeClock();
  const server = new FakeServer(clock);
  const sandbox = new FakeSandbox();
  const state = new State(join(newHome(), ".vindu"));
  state.writeTokens({ device: FAKE.deviceId, main: FAKE.main });
  state.writeConfig({ ...state.config(), device: { id: FAKE.deviceId, name: FAKE.name, email: FAKE.email }, sources: {} });
  store(state, approved, 1);
  const programs: { command: string[]; limits: Limits; end: (output?: Partial<Output>) => Promise<void> }[] = [];
  let count = 0;
  let stop = new AbortController();
  const m = {
    clock, server, sandbox, state, programs,
    started: undefined as undefined | (() => Promise<Response | void>),
    /** Runs until a test ends it */
    program: (command: string[], limits: Limits = {}) =>
      new Promise<Output>((resolve) => {
        programs.push({ command, limits, end: async (output) => (resolve({ ended: "exit", code: 0, out: "", err: "", ...output }), settle()) });
      }),
    async start() {
      const fetch = async (url: string, init: RequestInit) => {
        const aborted = new Promise<never>((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
        const asks = url.endsWith("/runner/result") && JSON.parse(init.body as string).status === "started";
        const instead = asks && m.started ? Promise.race([m.started(), aborted]) : undefined;
        const real = await Promise.race([server.fetch(new Request(url, init)), aborted]);
        return (await instead) ?? real;
      };
      void run({ state, sources: [], clock, random: () => 1, fetch, signal: stop.signal, sandbox, program: m.program });
      await clock.advance(5 * SEC);
    },
    async restart() {
      stop.abort();
      await settle();
      stop = new AbortController();
      await m.start();
    },
    /** One command, as the server hands it out */
    async send(more: Partial<Command> = {}) {
      const { id: itemId, name, sha256 } = approved;
      const command: Command = { id: `command-${++count}`, kind: "run_action", itemId, name, sha256, expiresAt: Math.floor(clock.now() / SEC) + 5, ...more };
      server.send(command);
      await clock.advance(1_100); // the next call of the machine comes a second after the last one
      return command.id;
    },
    /** What the server has heard, without the times */
    results: () => server.to("/runner/result").map(({ body: { durationMs: _, ...body } }) => body),
    log: () => readFileSync(join(state.dir, "log/vindu.log"), "utf8"),
  };
  await m.start();
  return m;
}

describe("a command", () => {
  test("asks first, then runs the approved text as it is, in the home folder and within its limits, and tells how it ended", async () => {
    const m = await machine();
    const commandId = await m.send();
    expect(m.results()).toEqual([{ commandId, status: "started" }]);
    expect(m.programs.map(({ command }) => command)).toEqual([["/bin/sh", "-c", "echo \"a  b\"\n# é"]]);
    expect(m.programs[0].limits).toMatchObject({ cwd: homedir(), limitSec: 600, limitMemory: 1024 * 1024 * 1024 });
    expect(m.programs[0].limits.env, "nothing from the board reaches it").toBeUndefined();
    await m.clock.advance(2 * MIN);
    await m.programs[0].end({ out: "marked output", err: "marked error" });
    expect(m.results().slice(1)).toEqual([{ commandId, status: "ok", exitCode: 0 }]);
    expect(Math.round(m.server.to("/runner/result")[1].body.durationMs / SEC)).toBe(121);
    expect(JSON.stringify(m.server.requests)).not.toContain("marked");
    expect(m.log()).toContain("marked output");
    expect(m.log()).toContain("marked error");
  });

  test.each([
    ["an exit code", { code: 3 }, { status: "failed", exitCode: 3 }],
    ["a signal", { code: null }, { status: "failed", errorClass: "signal" }],
    ["10 minutes", { ended: "time", code: null }, { status: "timeout" }],
    ["too much memory", { ended: "memory", code: null }, { status: "failed", errorClass: "memory" }],
    ["no start", { ended: "not_started", code: null }, { status: "failed", errorClass: "not_started" }],
  ] as [string, Partial<Output>, object][])("that ends with %s", async (_what, output, result) => {
    const m = await machine();
    const commandId = await m.send();
    await m.programs[0].end(output);
    expect(m.results().slice(1)).toEqual([{ commandId, ...result }]);
  });

  test("with characters in its output that change a terminal is written to the log with codes", async () => {
    const m = await machine();
    await m.send();
    await m.programs[0].end({ out: "one\ntwo\u001b[2J" });
    expect(m.log()).toContain("one\ntwo\\u{1B}[2J");
  });

  test("two clicks run it twice, also at the same time, and each gets its own result", async () => {
    const m = await machine();
    const [one, two] = [await m.send(), await m.send()];
    expect(m.programs).toHaveLength(2);
    await m.programs[1].end({ code: 2 });
    await m.programs[0].end();
    expect(m.results().slice(2)).toEqual([{ commandId: two, status: "failed", exitCode: 2 }, { commandId: one, status: "ok", exitCode: 0 }]);
  });

  test("delivered twice, and once more after a restart: one run and one result", async () => {
    const m = await machine();
    const command = { id: "same" };
    await m.send(command);
    await m.send(command);
    await m.programs[0].end();
    await m.restart();
    await m.send(command);
    await m.clock.advance(MIN);
    expect(m.programs).toHaveLength(1);
    expect(m.results().map(({ status }) => status).filter((status) => status !== "started")).toEqual(["ok"]);
    expect(m.results().filter(({ status }) => status === "started")).toHaveLength(3);
  });

  test("its result is sent again until the server has it", async () => {
    const m = await machine();
    await m.send();
    m.server.reply("/runner/result", 500, undefined, 3);
    await m.programs[0].end();
    await m.clock.advance(MIN);
    expect(m.results().map(({ status }) => status)).toEqual(["started", "ok", "ok", "ok", "ok"]);
  });

  test("a result that the server refuses is not sent again", async () => {
    const m = await machine();
    await m.send();
    m.server.reply("/runner/result", 404);
    await m.programs[0].end();
    await m.clock.advance(10 * MIN);
    expect(m.results()).toHaveLength(2);
  });
});

describe("within 5 seconds or never", () => {
  const late = [{ commandId: "command-1", status: "started" }, { commandId: "command-1", status: "refused", errorClass: "late" }];

  test("a yes that comes after 6 seconds starts nothing", async () => {
    const m = await machine();
    m.started = () => m.clock.sleep(6 * SEC);
    await m.send();
    await m.clock.advance(MIN);
    expect([m.programs, m.results()]).toEqual([[], late]);
  });

  test("a yes that comes after 4 seconds starts it", async () => {
    const m = await machine();
    m.started = () => m.clock.sleep(4 * SEC);
    await m.send();
    await m.clock.advance(MIN);
    expect(m.programs).toHaveLength(1);
  });

  test("a machine that slept while it asked, or whose clock went back, starts nothing", async () => {
    for (const jump of [20 * SEC, -20 * SEC]) {
      const m = await machine();
      m.started = async () => m.clock.jump(jump);
      await m.send();
      await m.clock.advance(MIN);
      expect([m.programs, m.results()]).toEqual([[], late]);
    }
  });

  test("no answer, or one that is no answer, counts as late, and it does not ask twice", async () => {
    for (const started of [() => new Promise<void>(() => {}), () => Promise.reject(new Error("no network")), async () => new Response(null, { status: 502 }), async () => new Response("a hotel", { status: 200 })]) {
      const m = await machine();
      m.started = started;
      await m.send();
      await m.clock.advance(MIN);
      expect([m.programs, m.results()]).toEqual([[], late]);
    }
  });

  test("after a no nothing runs and nothing is sent", async () => {
    const m = await machine();
    m.started = async () => Response.json({ code: "expired" }, { status: 409 });
    await m.send();
    await m.clock.advance(MIN);
    expect([m.programs, m.results()]).toEqual([[], late.slice(0, 1)]);
  });
});

describe("only what was approved here", () => {
  const refused = (errorClass: string) => [{ commandId: "command-1", status: "refused", errorClass }];

  test("one changed byte gives `refused`, without asking whether it may start", async () => {
    const m = await machine();
    writeFileSync(join(m.state.dir, "items/item-1.txt"), backup.payload.replace("a  b", "a b"));
    await m.send();
    expect([m.programs, m.results()]).toEqual([[], refused("changed")]);
  });

  test("not one that was changed or removed while the board was asked", async () => {
    for (const change of [(m: Awaited<ReturnType<typeof machine>>) => writeFileSync(join(m.state.dir, "items/item-1.txt"), "changed"), (m: Awaited<ReturnType<typeof machine>>) => remove(m.state, "backup-now")]) {
      const m = await machine();
      m.started = async () => void change(m);
      await m.send();
      await m.clock.advance(MIN);
      expect([m.programs, m.results()]).toEqual([[], [{ commandId: "command-1", status: "started" }, ...refused("changed")]]);
    }
  });

  test("id and hash must both match, and the name does not count", async () => {
    for (const more of [{ itemId: "item-2" }, { sha256: "0".repeat(64) }]) {
      const m = await machine();
      await m.send(more);
      expect([m.programs, m.results()]).toEqual([[], refused("changed")]);
    }
    const m = await machine();
    await m.send({ name: "another-name" });
    expect(m.programs).toHaveLength(1);
  });

  test("not one that was removed here, and not a collector", async () => {
    const m = await machine();
    remove(m.state, "backup-now");
    await m.send();
    expect([m.programs, m.results()]).toEqual([[], refused("changed")]);
    const c = await machine(item("item-1", collector) as typeof backup);
    await c.send();
    expect([c.programs, c.results()]).toEqual([[], refused("changed")]);
  });

  test("not one that was approved for another account", async () => {
    const m = await machine();
    const [record] = m.state.itemRecords(accountOf(m.state.config()));
    m.state.writeItem({ ...record, account: "other@example.com (account-2) at https://www.vindu.day" }, Buffer.from(backup.payload));
    await m.send();
    expect([m.programs, m.results()]).toEqual([[], refused("changed")]);
  });

  test("nothing of the command but its ids is used", async () => {
    const m = await machine();
    await m.send({ payload: "echo marked", args: ["marked"], env: { X: "marked" } } as Partial<Command>);
    expect(m.programs).toHaveLength(1);
    expect(JSON.stringify(m.programs)).not.toContain("marked");
  });

  test("while the check of the sandbox has not passed, nothing runs", async () => {
    const m = await machine();
    m.sandbox.problem = "The made-up tool is missing.";
    await m.restart();
    await m.send();
    expect([m.programs, m.results()]).toEqual([[], refused("not_ready")]);
  });

  test("a command without an id does no harm", async () => {
    const m = await machine();
    await m.send({ id: undefined });
    await m.send();
    expect(m.programs).toHaveLength(1);
  });
});
