// The four personal sources of a Mac as the ordinary runner knows them: the command, the walk, the report. The second program
// is a stand-in here. Its own tests are in runner-personal.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE, FakeServer } from "../../scripts/fake-server";
import { DEEP_SOURCES, MAC_SOURCES_SHIPPED } from "../../src/protocol";
import { macSources } from "../../src/sources/mac";
import { State } from "../../src/state";
import { newHome } from "../core/helpers";
import { runAt } from "../sources-local/helpers";

setDefaultTimeout(60_000);

const cleanUp: (() => unknown)[] = [];
afterEach(async () => {
  for (const end of cleanUp.splice(0)) await end();
});

const RUNNER = join(import.meta.dir, "../..");
const onMac = describe.if(process.platform === "darwin");
/** Not all of them may be left in a later version. */
const name = MAC_SOURCES_SHIPPED[0];

/** A paired machine. `answers` are the states that the second program writes, one per start; the last one stays. "busy" is what it
 * writes when the other app was using its data: still on, but not read. */
function machine(answers: (string | undefined)[] = ["on"]) {
  const home = realpathSync(newHome());
  const state = new State(join(home, ".vindu"));
  state.writeTokens({ device: FAKE.deviceId, main: FAKE.main, deep: FAKE.deep });
  state.writeConfig({ server: "http://127.0.0.1:1", device: { id: FAKE.deviceId, name: FAKE.name, email: FAKE.email }, sources: {} });
  const said: string[] = [];
  const started: string[][] = [];
  const write = (source: string, about: object) => writeFileSync(join(state.dir, "personal.json"), JSON.stringify({ device: FAKE.deviceId, sources: { [source]: about } }));
  const source = (which: string, returns = 0, code = 0) => {
    state.writeConfig({ ...state.config(), sources: { [which]: { on: true, onSeq: 1, content: false } } });
    return macSources({
      shipped: DEEP_SOURCES,
      platform: "darwin",
      home,
      limitMs: 300,
      run: async (command) => {
        started.push(command);
        const is = answers.length > 1 ? answers.shift() : answers[0];
        const at = Math.floor(Date.now() / 1000);
        if (command[0] === "/bin/launchctl" && is) write(which, { onSeq: 1, at, ...(is === "busy" ? { state: "on", lastOk: at - 900 } : { state: is, lastOk: is === "on" ? at : undefined }) });
        return { ended: "exit", code, out: "", err: "" };
      },
      say: (text) => void said.push(text),
      askReturn: () => returns-- > 0,
    }).find((s) => s.name === which)!;
  };
  return { home, state, said, started, write, source };
}
const START = ["/bin/launchctl", "kickstart", `gui/${process.getuid!()}/day.vindu.personal`];
const SETTINGS = ["/usr/bin/open", "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_FilesAndFolders"];

describe("the walk after turning one on", () => {
  test("says nothing about folders when the program can read already", async () => {
    const { source, said, started } = machine(["on"]);
    await source("mail").setUp!();
    expect(started).toEqual([START]);
    expect(said.join("\n")).toContain("can read");
    expect(said.join("\n")).not.toContain("Library");
  });

  test("starts the program again when the first start came while it was just ending", async () => {
    const { source, said, started } = machine([undefined, "on"]);
    await source("mail").setUp!();
    expect(started).toEqual([START, START]);
    expect(said.at(-1)).toContain("can read");
  });

  for (const [which, folder] of [["mail", "Library/Mail"], ["messages", "Library/Messages"], ["safari", "Library/Safari"], ["app_usage", "Library/Application Support/Knowledge"]]) {
    test(`${which}: opens the page in System Settings, names the folder and waits until it works`, async () => {
      const { source, said, started, home } = machine(["permission_needed", undefined, "permission_needed", "on"]);
      await source(which, 5).setUp!();
      expect(started).toEqual([START, SETTINGS, START, START]);
      const text = said.join("\n");
      expect(text).toContain(join(home, folder));
      expect(text).toContain("Files & Folders");
      expect(text).toContain("still refuses");
      expect(said.at(-1)).toContain("can read");
      // Nothing that is not true or that vindu never asks for.
      expect(text).not.toMatch(/Full Disk|Bypass|how many/i);
    });
  }

  test("does not say that it can read what it has not read, because the other app was using it", async () => {
    const { source, said, started } = machine(["permission_needed", undefined, "busy"]);
    await source("mail", 5).setUp!();
    expect(started).toEqual([START, SETTINGS, START]);
    expect(said.at(-1)).toContain("within 15 minutes");
    expect(said.join("\n")).not.toContain("can read");
  });

  test("ends without waiting when nobody is there to press Return", async () => {
    const { source, said, started } = machine(["permission_needed"]);
    await source("mail", 0).setUp!();
    expect(started).toEqual([START, SETTINGS]);
    expect(said.at(-1)).toContain("vindu source on mail");
  });

  test("says what is wrong when the program does not start, does not answer, or finds nothing", async () => {
    const off = machine([undefined]);
    await off.source("mail", 0, 113).setUp!();
    expect(off.said.join()).toContain("install vindu again");
    const silent = machine([undefined]);
    await silent.source("mail").setUp!();
    expect(silent.said.join()).toContain("vindu status");
    const never = machine(["unavailable"]);
    await never.source("mail").setUp!();
    expect(never.said.join()).toContain("no data");
    const old = machine();
    old.state.writeTokens({ device: FAKE.deviceId, main: FAKE.main });
    await old.source("mail").setUp!();
    expect(old.started).toEqual([]);
    expect(old.said.join()).toContain("vindu pair");
  });
});

describe("what the runner reports", () => {
  test("only the state that the other program wrote, and never data", async () => {
    const { source, write } = machine();
    const mail = source("mail");
    expect(await mail.collect(runAt(0))).toEqual({ note: "Not read yet." });
    write("mail", { onSeq: 1, at: 1_798_000_000, state: "on", lastOk: 1_798_000_000 });
    expect(await mail.collect(runAt(0))).toEqual({ note: expect.stringMatching(/^Last read: \w+ \d+, 202\d at /) });
    write("mail", { onSeq: 1, at: 1_798_000_000, state: "on", lastOk: 1_798_000_000, refused: "key_limit" });
    expect((await mail.collect(runAt(0))).note).toContain("key_limit");
    const states = { permission_needed: "vindu source on mail", unavailable: "no data", error: "cannot read" };
    for (const [is, text] of Object.entries(states)) {
      write("mail", { onSeq: 1, at: 1_798_000_000, state: is });
      await expect(mail.collect(runAt(0))).rejects.toMatchObject({ state: is, message: expect.stringContaining(text) });
      await expect(mail.collect(runAt(0))).rejects.toMatchObject({ message: expect.not.stringContaining("Last read") });
      // Since when the numbers on the board stand still.
      write("mail", { onSeq: 1, at: 1_798_000_900, state: is, lastOk: 1_798_000_000 });
      await expect(mail.collect(runAt(0))).rejects.toMatchObject({ state: is, message: expect.stringMatching(/ Last read: \w+ \d+, 202\d at .+\.$/) });
    }
    write("mail", { onSeq: 1, at: 1_798_000_900, state: "on", lastOk: 1_798_000_000 });
    expect((await mail.collect(runAt(0))).note).toMatch(/^Last read: \w+ \d+, 202\d at .+ using its data/);
    write("mail", { onSeq: 1, at: 1, state: "on", blocked: true });
    await expect(mail.collect(runAt(0))).rejects.toMatchObject({ state: "off", message: expect.stringContaining("deleted") });
    write("mail", { onSeq: 1, at: 1, state: "<script>" });
    await expect(mail.collect(runAt(0))).rejects.toMatchObject({ state: "error" });
  });

  test("what was found before it was turned on again no longer counts", async () => {
    const { source, write, state } = machine();
    const mail = source("mail");
    write("mail", { onSeq: 1, at: 1, state: "on", blocked: true });
    state.writeConfig({ ...state.config(), sources: { mail: { on: true, onSeq: 2, content: false } } });
    expect(await mail.collect(runAt(0))).toEqual({ note: "Not read yet." });
  });
});

describe("the list of this version", () => {
  /** The real commands of a runner whose list is another one. */
  function version(list: readonly string[]) {
    const { home, state } = machine();
    const copy = join(home, "runner");
    mkdirSync(copy);
    for (const part of ["src", "linux"]) cpSync(join(RUNNER, part), join(copy, part), { recursive: true });
    const file = join(copy, "src/protocol.ts");
    writeFileSync(file, readFileSync(file, "utf8").replace(/(MAC_SOURCES_SHIPPED: readonly string\[\] = )\[.*\];/, `$1${JSON.stringify(list)};`));
    const child = async (...args: string[]) => {
      const { exitCode, stdout, stderr } = Bun.spawnSync([process.execPath, join(copy, "src/cli.ts"), ...args], { env: { PATH: process.env.PATH, HOME: home }, stdin: "ignore" });
      return { code: exitCode, out: stdout.toString() + stderr.toString() };
    };
    return { state, vindu: child };
  }

  onMac("on a Mac", () => {
    for (const list of [DEEP_SOURCES, ["safari", "app_usage"], []]) {
      test(`${list.length} sources`, async () => {
        const { vindu, state } = version(list);
        const { sources, ...rest } = state.config();
        state.writeConfig({ ...rest, device: undefined, sources }); // not paired: it starts nothing on this Mac
        const status = (await vindu("status")).out;
        for (const which of DEEP_SOURCES) {
          const { code, out } = await vindu("source", "on", which);
          expect([which, code]).toEqual([which, list.includes(which) ? 0 : 1]);
          if (!list.includes(which)) expect(out).toBe(`${which} is not in this version of vindu.\n`);
          expect(status.includes(`vindu source on ${which}`)).toBe(list.includes(which));
        }
        expect(Object.keys(state.config().sources).sort()).toEqual([...list].sort());
        for (const which of list) expect((await vindu("content", "on", which)).code).toBe(0);
        // What was sent before does not go by itself when nothing is sent any more.
        for (const which of list) expect((await vindu("content", "off", which)).out).toContain("next run");
        for (const which of list) await vindu("source", "off", which);
        for (const which of list) expect((await vindu("content", "off", which)).out).toContain(`vindu source remove ${which}`);
      });
    }

    test("one that an older version turned on can still be turned off", async () => {
      const { vindu, state } = version([]);
      state.writeConfig({ ...state.config(), sources: { mail: { on: true, onSeq: 1, content: true } } });
      expect((await vindu("source", "on", "mail")).out).toBe("mail is not in this version of vindu.\n");
      expect((await vindu("source", "off", "mail")).code).toBe(0);
      expect(state.config().sources.mail.on).toBe(false);
    });
  });

  test("on Linux there are none", () => {
    expect(macSources({ platform: "linux" })).toEqual([]);
  });
});

onMac("the real service", () => {
  test("reports the state and content, and pushes nothing of it", async () => {
    if (!name) return expect(MAC_SOURCES_SHIPPED).toEqual([]);
    const { home, state, write } = machine();
    const server = new FakeServer();
    const listener = server.listen();
    cleanUp.push(() => listener.stop(true));
    state.writeConfig({ ...state.config(), server: listener.url.origin, sources: { [name]: { on: true, onSeq: 1, content: true } } });
    write(name, { onSeq: 1, at: 1, state: "permission_needed" });
    const env = { PATH: process.env.PATH, HOME: home };
    const service = Bun.spawn([process.execPath, join(RUNNER, "src/cli.ts"), "run"], { env, stdin: "ignore", stdout: "ignore", stderr: "inherit" });
    cleanUp.push(() => (service.kill(), service.exited));
    const until = async (what: string, check: () => boolean) => {
      for (const end = Date.now() + 40_000; !check(); await Bun.sleep(100)) if (Date.now() > end) throw new Error(`waited 40 s for ${what}`);
    };
    await until("the state in a report", () => server.to("/runner/next").at(-1)?.body.sources.some((s: any) => s.name === name && s.state === "permission_needed" && s.content && s.onSeq === 1));
    expect(server.to("/push")).toEqual([]);
    const status = Bun.spawnSync([process.execPath, join(RUNNER, "src/cli.ts"), "status"], { env });
    expect(status.stdout.toString()).toMatch(new RegExp(`${name} +permission needed, with text`));
  });
});

onMac("uninstall", () => {
  test("says that macOS keeps the folders, only when one of them was ever turned on", async () => {
    for (const used of [true, false]) {
      const { home, state } = machine();
      if (used) state.writeConfig({ ...state.config(), sources: { mail: { on: false, onSeq: 1, content: false } } });
      // Never the real login item: without its app the program finds none.
      const child = Bun.spawnSync([process.execPath, join(RUNNER, "src/cli.ts"), "uninstall"], { env: { PATH: process.env.PATH, HOME: home }, stdin: new Blob(["y\n"]) });
      expect(child.exitCode).toBe(0);
      expect(child.stdout.toString().includes("Files & Folders")).toBe(used);
    }
  });
});
