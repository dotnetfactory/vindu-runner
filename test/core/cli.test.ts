import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { FAKE, FakeServer } from "../../scripts/fake-server";
import { systemd } from "../../src/cli";
import { RUNNER_VERSION } from "../../src/protocol";
import { sandbox } from "../../src/sandbox";
import { sources as builtIn } from "../../src/sources";
import { State } from "../../src/state";
import { lockHeld, modes, newHome, walledOff } from "./helpers";

setDefaultTimeout(60_000);

const ENTRY = join(import.meta.dir, "cli-with-sources.ts");
const cleanUp: (() => unknown)[] = [];
afterEach(async () => {
  for (const end of cleanUp.splice(0)) await end();
});

const env = (home: string) => ({ PATH: process.env.PATH, HOME: home });

function setup() {
  const home = newHome();
  const server = new FakeServer();
  server.pairing.shift(); // confirmed at the first question, to save time
  const listener = server.listen();
  cleanUp.push(() => listener.stop(true));
  const address = listener.url.origin;
  /** Runs one command to its end. `out` holds everything it printed. */
  async function vindu(args: string[], input = "") {
    const command = [process.execPath, ENTRY, ...args];
    const child = Bun.spawn(args[0] === "uninstall" ? walledOff(...command) : command, { env: env(home), stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([child.stdout.text(), child.stderr.text()]);
    return { code: await child.exited, out: out + err };
  }
  function service() {
    const child = Bun.spawn([process.execPath, ENTRY, "run"], { env: env(home), stdin: "ignore", stdout: "ignore", stderr: "inherit" });
    cleanUp.push(() => (child.kill(), child.exited));
    return child;
  }
  const state = new State(join(home, ".vindu"));
  /** What "vindu pair" leaves behind, without its 2 seconds. */
  const paired = () => {
    state.writeTokens({ device: FAKE.deviceId, server: address, main: FAKE.main, deep: FAKE.deep });
    const first = { on: true, onSeq: 1, content: false };
    state.writeConfig({ server: address, device: { id: FAKE.deviceId, name: FAKE.name, email: FAKE.email, accountId: FAKE.accountId }, sources: { machine: first, ai_tools: first } });
  };
  return { home, server, vindu, service, state, paired, pair: () => vindu(["pair", "--server", address]) };
}

const seconds = () => Math.floor(Date.now() / 1000);

async function until(what: string, check: () => boolean, ms = 20_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`waited ${ms} ms for: ${what}`);
    await Bun.sleep(50);
  }
}

describe("pair", () => {
  test("prints code and address, asks every 2 seconds, stores the tokens and turns on the first sources", async () => {
    const { pair, server, state, home } = setup();
    server.pairing.unshift({ status: "pending" });
    const { code, out } = await pair();
    expect(code).toBe(0);
    for (const text of ["K7QM-42XD", "https://www.vindu.day/link", FAKE.name, FAKE.email, "machine, ai_tools", "  ~/.local/bin/vindu source on git --folder <path>\n"]) expect(out).toContain(text);
    expect(out).not.toContain("vdd_");
    expect(out).not.toContain("vdp_");

    expect(server.to("/pair")[0].body).toEqual({ kind: "device", hostname: expect.any(String), os: process.platform === "darwin" ? "macos" : "linux", arch: process.arch, runnerVersion: RUNNER_VERSION });
    const polls = server.to("/pair/status");
    expect(polls.map((p) => p.body)).toEqual([{ secret: FAKE.secret }, { secret: FAKE.secret }]);
    expect(polls[1].at - polls[0].at).toBeGreaterThanOrEqual(1);
    expect(state.tokens()).toEqual({ device: FAKE.deviceId, server: state.config().server, main: FAKE.main, deep: FAKE.deep });
    const { machine, ai_tools } = state.config().sources;
    expect(machine).toEqual({ on: true, onSeq: expect.any(Number), content: false });
    expect(ai_tools).toEqual(machine);
    expect(machine.onSeq).toBeGreaterThanOrEqual(polls[1].at);
    expect(machine.onSeq).toBeLessThanOrEqual(seconds());
    expect(modes(home)).toEqual([". 700", "config.json 600", "tokens.json 600"]);
  });

  test("an expired code gives a plain message and the way on", async () => {
    const { pair, server, state } = setup();
    server.pairing = [{ status: "expired" }];
    const { code, out } = await pair();
    expect(code).toBe(1);
    expect(out).toContain("That code has expired. Type `vindu pair` to get a new one.");
    expect(state.tokens()).toBeUndefined();
  });

  test("a code that nobody confirms ends by itself, also when the server is gone", async () => {
    const { pair, server } = setup();
    server.expiresInSec = 3;
    server.reply("/pair/status", 500);
    expect((await pair()).out).toContain("That code has expired");
  });

  // Before, both said "Connected", and the machine could be left with a token that the board had taken back
  test("the newest one counts: an older one ends by itself, also when nobody sees it any more", async () => {
    const { pair, server, home, state } = setup();
    const confirmed = server.pairing;
    server.pairing = [{ status: "pending" }];
    const first = pair();
    await until("the first question", () => server.to("/pair/status").length > 0);
    const second = pair();
    expect(await first).toEqual({ code: 1, out: expect.stringContaining("`vindu pair` was typed again on this machine, so this code counts no more. Type the one that it shows there.\n") });
    expect(state.tokens()).toBeUndefined();
    server.pairing = confirmed;
    expect((await second).code).toBe(0);
    expect(modes(home)).toEqual([". 700", "config.json 600", "tokens.json 600"]);
  });

  test("a late answer to an older one does not stop the newer one", async () => {
    const { pair, server, state } = setup();
    let second: ReturnType<typeof pair> | undefined;
    server.onRequest = async ({ path }) => {
      if (path !== "/pair" || second) return;
      second = pair();
      await until("the code of the second one", () => server.to("/pair").length > 1);
    };
    expect((await pair()).out).toContain("`vindu pair` was typed again on this machine");
    expect((await second!).code).toBe(0);
    expect(state.tokens()).toBeDefined();
  });

  test("vindu uninstall ends one that waits for its yes, and no token is written after it", async () => {
    const { server, vindu, state } = setup();
    server.pairing.unshift({ status: "pending" });
    const pairing = (address: string) => vindu(["pair", "--server", address]);
    const listener = server.listen();
    cleanUp.push(() => listener.stop(true));
    const waiting = pairing(listener.url.origin);
    await until("the first question", () => server.to("/pair/status").length > 0);
    expect((await vindu(["uninstall"], "y\n")).out).toContain("Settings, tokens and keys are deleted.");
    expect(await waiting).toEqual({ code: 1, out: expect.stringContaining("vindu was removed from this machine or another `vindu pair` ended in the meantime, so this code counts no more.") });
    expect([existsSync(state.dir), server.to("/pair/status").length]).toEqual([false, 1]);
  });

  test("only https, or http on this machine", async () => {
    const { vindu } = setup();
    for (const bad of ["http://www.vindu.day", "http://192.168.1.4:3000", "http://localhost.example.com", "ftp://localhost", "nonsense", "https://a:b@example.com", "https://example.com/path"]) {
      const { code, out } = await vindu(["pair", "--server", bad]);
      expect([bad, code]).toEqual([bad, 1]);
      expect(out).toContain("https");
    }
  });

  test("a redirect is not followed", async () => {
    const { pair, server } = setup();
    server.reply("/pair", 302, undefined, Infinity, { location: "/api/v1/elsewhere" });
    expect((await pair()).code).toBe(1);
    expect(server.requests.map((r) => r.path)).toEqual(["/pair"]);
  });

  // As another device each time: that is what a second pairing gives, also after a restore of the server.
  test("pairing again keeps the settings and turns nothing on, not even a source it has no entry for", async () => {
    const { pair, vindu, state, server } = setup();
    const again = (deviceId: string) => ((server.pairing = [{ ...(server.pairing[0] as object), deviceId }]), pair());
    await pair();
    await vindu(["source", "off", "ai_tools"]);
    await vindu(["source", "on", "machine"]);
    const { sources } = state.config();
    expect([sources.machine.on, sources.ai_tools.on]).toEqual([true, false]);
    await again("device-2");
    expect(state.config().device!.id).toBe("device-2");
    expect(state.config().sources).toEqual(sources);

    const { ai_tools: _, ...others } = sources; // such as a source that came with a later version
    state.writeConfig({ ...state.config(), sources: others });
    const { out } = await again("device-3");
    expect(state.config().sources).toEqual(others);
    expect(out).toContain("Turned on: machine.");
    expect(out).toContain("  ~/.local/bin/vindu source on ai_tools\n");
  });

  test("a machine that 0.1.0 or 0.1.1 connected stays connected after the update, with the same files", async () => {
    const { vindu, service, paired, state, server, home } = setup();
    paired();
    // As those versions wrote it: it does not name its server
    const file = join(home, ".vindu/tokens.json");
    writeFileSync(file, JSON.stringify({ device: FAKE.deviceId, main: FAKE.main, deep: FAKE.deep }, null, 2));
    const before = ["tokens.json", "config.json"].map((name) => readFileSync(join(home, ".vindu", name), "utf8"));
    expect((await vindu(["status"])).out).toContain(`Machine:       ${FAKE.name}, on the board of ${FAKE.email}`);
    service();
    await until("a push", () => server.to("/push").length > 0);
    expect(server.requests.every((r) => r.token === FAKE.main)).toBe(true);
    expect(server.to("/pair")).toEqual([]);
    expect(["tokens.json", "config.json"].map((name) => readFileSync(join(home, ".vindu", name), "utf8"))).toEqual(before);
    expect(state.tokensOf(state.config())?.main).toBe(FAKE.main);
  });

  test("another account: every source goes off, with its options and its text, and the way back is on the screen", async () => {
    const { pair, vindu, paired, state, server, home } = setup();
    paired();
    await vindu(["source", "on", "git", "--folder", "/made-up/code"]);
    await vindu(["source", "on", "calendar"]);
    await vindu(["content", "on", "calendar"]);
    await vindu(["secret", "set", "STRIPE_KEY"], "rk_made_up");
    const before = state.config().sources;
    // An earlier try with this account stopped between its two files
    state.writeTokens({ device: "device-2", main: FAKE.main });
    server.pairing = [{ ...(server.pairing[0] as object), deviceId: "device-3", name: "desk", email: "other@example.com", accountId: "account-2" }];
    const { code, out } = await pair();
    expect(code).toBe(0);
    expect(state.config().device).toEqual({ id: "device-3", name: "desk", email: "other@example.com", accountId: "account-2" });
    expect(state.config().sources).toEqual(Object.fromEntries(Object.entries(before).map(([name, { onSeq }]) => [name, { on: false, onSeq, content: false }])));
    expect(out).toContain("Connected as desk to the board of other@example.com.");
    expect(out).toContain(`Before, this machine was connected to the board of ${FAKE.email} at http://127.0.0.1:`);
    expect(out).toContain("Turned off: machine, ai_tools, git, calendar.");
    expect(out).toContain("Turned on: nothing yet.");
    expect(out).toContain("  ~/.local/bin/vindu source on git --folder <path>\n      before: /made-up/code\n");
    expect(out).toContain("  ~/.local/bin/vindu source on calendar\n      before: with text. For that also: vindu content on calendar\n");
    expect(out).toContain("  ~/.local/bin/vindu source on machine\n");
    expect(modes(home)).toContain("secrets.json 600"); // a key sends nothing by itself

    // The options that were typed for the other board do not come back by themselves
    expect((await vindu(["source", "on", "git"])).out).toContain("Name a folder");
    // From here on this is the machine's own account
    await vindu(["source", "on", "machine"]);
    const { sources } = state.config();
    expect((await pair()).out).toContain("Turned on: machine.");
    expect(state.config().sources).toEqual(sources);
  });

  const again = (server: FakeServer, change: object) => (server.pairing = [{ ...(server.pairing[0] as object), deviceId: "device-2", ...change }]);
  for (const [what, before, change] of [
    ["an account that was deleted and made again with the same address", FAKE.accountId, { accountId: "account-2" }],
    ["a machine that a version before 0.1.1 connected", undefined, {}],
    ["a server that does not say which account it is", undefined, { accountId: undefined }],
  ] as const)
    test(`${what}: every source goes off`, async () => {
      const { pair, paired, state, server } = setup();
      paired();
      const { device, ...config } = state.config();
      state.writeConfig({ ...config, device: { ...device!, accountId: before } });
      again(server, change);
      const { code, out } = await pair();
      expect(code).toBe(0);
      expect(Object.values(state.config().sources).map(({ on }) => on)).toEqual([false, false]);
      expect(out).toContain(`connected to the board of ${FAKE.email} at http://127.0.0.1:`);
      expect(out).toContain("another account, or one of which vindu cannot tell that it is the same");
      expect(out).toContain("Turned off: machine, ai_tools.");
      expect(out).not.toContain("account-");
    });

  test("another server with the same address of the account: the running service sends it nothing until it is typed", async () => {
    const { pair, vindu, service, paired, state, server } = setup();
    paired();
    service();
    await until("a push to the first server", () => server.to("/push").length > 0);
    const other = new FakeServer();
    other.pairing.shift();
    const listener = other.listen();
    cleanUp.push(() => listener.stop(true));
    const { out } = await vindu(["pair", "--server", listener.url.origin]);
    expect(out).toContain("Turned off: machine, ai_tools.");
    await until("a contact with the new server", () => other.to("/runner/next").length > 0);
    await Bun.sleep(4_000); // longer than the service waits before a push
    expect(other.to("/push")).toEqual([]);
    expect(other.to("/runner/next")[0].body.sources.filter(({ state }: { state: string }) => state !== "off")).toEqual([]);
    await vindu(["source", "on", "machine"]);
    await until("a push to the new server", () => other.to("/push").length > 0);
    expect(Object.keys(other.to("/push")[0].body.sources)).toEqual(["machine"]);

    expect((await pair()).out).toContain("Turned off: machine."); // and back
    expect(state.config().sources.machine.on).toBe(false);
  });

  test("the first pairing leaves a source off that was turned off before it", async () => {
    const { pair, vindu, state } = setup();
    await vindu(["source", "off", "ai_tools"]);
    await pair();
    const { machine, ai_tools } = state.config().sources;
    expect([machine.on, ai_tools.on]).toEqual([true, false]);
  });

  test("pairing again does not call a source on that was deleted on the board", async () => {
    const { pair, paired, state } = setup();
    paired();
    state.writeRun({ device: FAKE.deviceId, sources: { ai_tools: { blockedSeq: 1 } } });
    const { out } = await pair();
    expect(out).toContain("Turned on: machine.");
    expect(out).toContain("  ~/.local/bin/vindu source on ai_tools\n");
  });
});

describe("settings", () => {
  test("onSeq is the second in which a source is turned on, always higher than before, and nothing else changes it", async () => {
    const { vindu, state } = setup();
    const seq = () => state.config().sources.machine.onSeq;
    const start = seconds();
    let before = 0;
    for (const action of ["on", "off", "on", "on", "remove", "on"]) {
      expect((await vindu(["source", action, "machine"])).code).toBe(0);
      if (action !== "on") expect(seq()).toBe(before);
      else {
        expect(seq()).toBeGreaterThan(before);
        expect(seq()).toBeGreaterThanOrEqual(start);
        expect(seq()).toBeLessThanOrEqual(seconds() + 3); // one more each time within one second
      }
      before = seq();
    }

    const ahead = seconds() + 86_400; // turned on while the clock was a day ahead
    const config = state.config();
    config.sources.machine.onSeq = ahead;
    state.writeConfig(config);
    await vindu(["source", "on", "machine"]);
    expect(seq()).toBe(ahead + 1);
  });

  test("options go to the source, are kept over off and on, and a mistake changes nothing", async () => {
    const { vindu, state } = setup();
    const wrong = await vindu(["source", "on", "git"]);
    expect(wrong).toEqual({ code: 1, out: "Name a folder: vindu source on git --folder <path>\n" });
    expect(existsSync(state.dir)).toBe(false);
    await vindu(["source", "on", "git", "--folder", "/a", "--folder", "/b"]);
    await vindu(["source", "off", "git"]);
    await vindu(["source", "on", "git"]);
    expect(state.config().sources.git).toEqual({ on: true, onSeq: expect.any(Number), content: false, options: { folders: ["/a", "/b"] } });
    expect((await vindu(["source", "on", "machine", "--folder", "/a"])).code).toBe(1);
  });

  test("unknown sources and commands are refused", async () => {
    const { vindu, state } = setup();
    for (const args of [["source", "on", "nope"], ["source", "off", "constructor"], ["source", "remove", "__proto__"], ["source", "on"], ["content", "on", "nope"], ["secret", "set"], ["secret", "set", "a-b"], ["frobnicate"], ["source", "maybe", "git"]]) {
      expect([args, (await vindu(args, "x")).code > 0]).toEqual([args, true]);
    }
    expect(existsSync(state.dir)).toBe(false);
  });

  test("content is off until it is typed, and only for a source that has text", async () => {
    const { vindu, state } = setup();
    await vindu(["source", "on", "calendar"]);
    expect(state.config().sources.calendar.content).toBe(false);
    await vindu(["content", "on", "calendar"]);
    expect(state.config().sources.calendar.content).toBe(true);
    await vindu(["content", "off", "calendar"]);
    expect(state.config().sources.calendar.content).toBe(false);
    expect((await vindu(["content", "on", "machine"])).code).toBe(1);
  });

  test("every command that writes leaves folders at 700 and files at 600", async () => {
    const { vindu, pair, home, service, server } = setup();
    mkdirSync(join(home, ".vindu"), { mode: 0o755 }); // made by something else, too open
    const check = (when: string) => {
      const wrong = modes(home).filter((line) => !/(^\.|^log) 700$|\.(json|log) 600$/.test(line));
      expect([when, wrong]).toEqual([when, []]);
    };
    await pair();
    check("pair");
    for (const args of [["source", "on", "stripe"], ["source", "off", "stripe"], ["content", "on", "calendar"], ["content", "off", "calendar"]]) {
      await vindu(args);
      check(args.join(" "));
    }
    await vindu(["secret", "set", "STRIPE_KEY"], "made-up");
    check("secret set");
    service();
    await until("a push", () => server.to("/push").length > 0);
    await until("the state file", () => existsSync(join(home, ".vindu/run.json")));
    check("run");
    expect(modes(home)).toEqual([". 700", "config.json 600", "log 700", "log/vindu.log 600", "run.json 600", "secrets.json 600", "tokens.json 600"]);
    await vindu(["source", "remove", "stripe"]);
    check("source remove");
  });
});

test("source on names the key that is missing and the command to store it, and says nothing once it is there", async () => {
  const { vindu, paired } = setup();
  paired();
  const { code, out } = await vindu(["source", "on", "stripe"]);
  expect([code, out]).toEqual([0, "stripe is on. It has no STRIPE_KEY on this machine yet. To store it, type: vindu secret set STRIPE_KEY\n"]);
  await vindu(["secret", "set", "STRIPE_KEY"], "made-up");
  expect((await vindu(["source", "on", "stripe"])).out).toBe("stripe is on.\n");
  expect((await vindu(["source", "on", "machine"])).out).toBe("machine is on.\n");
});

test("source on analytics: its key is a file, so the command names one", async () => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../src/cli.ts"), "source", "on", "analytics", "--property", "123456789"], { env: env(newHome()), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  expect(await child.stdout.text()).toEndWith("To store it, type: vindu secret set ANALYTICS_KEY < key.json\n");
});

describe("secret set", () => {
  test("reads standard input to the end, so a file can be given, and never shows it", async () => {
    const { vindu, state } = setup();
    const file = '{\n  "private_key": "made-up"\n}';
    const { code, out } = await vindu(["secret", "set", "ANALYTICS_KEY"], file + "\n");
    expect(code).toBe(0);
    expect(out).not.toContain("made-up");
    expect(state.secrets()).toEqual({ ANALYTICS_KEY: file });
    expect((await vindu(["secret", "set", "EMPTY"], "\n")).code).toBe(1);
    expect((await vindu(["secret", "set", "LONG"], "x".repeat(30_001))).code).toBe(1);
    expect((await vindu(["secret", "set", "ANALYTICS_KEY", "made-up"])).code).toBe(2);
  });

  test("in a terminal the typed value is not shown", async () => {
    const { home, state } = setup();
    let screen = "";
    const terminal = new Bun.Terminal({ cols: 80, rows: 24, data: (_, data) => void (screen += new TextDecoder().decode(data)) });
    cleanUp.push(() => terminal.close());
    // Slow after each text it writes, so the answer comes right behind the question
    const slow = join(home, "slow.ts");
    writeFileSync(slow, `const { stdout } = process, write = stdout.write.bind(stdout); stdout.write = (...text) => (write(...text), Bun.sleepSync(300), true);`);
    const child = Bun.spawn([process.execPath, "--preload", slow, ENTRY, "secret", "set", "STRIPE_KEY"], { env: env(home), terminal });
    await until("the question", () => screen.includes("STRIPE_KEY"));
    terminal.write("made-upx\x7f\r");
    expect(await child.exited).toBe(0);
    expect(screen).not.toContain("made");
    expect(state.secrets()).toEqual({ STRIPE_KEY: "made-up" });
  });

  test("Ctrl-C in a terminal stores nothing", async () => {
    const { home, state } = setup();
    let screen = "";
    const terminal = new Bun.Terminal({ cols: 80, rows: 24, data: (_, data) => void (screen += new TextDecoder().decode(data)) });
    cleanUp.push(() => terminal.close());
    const child = Bun.spawn([process.execPath, ENTRY, "secret", "set", "STRIPE_KEY"], { env: env(home), terminal });
    await until("the question", () => screen.includes("STRIPE_KEY"));
    terminal.write("made-up\x03");
    expect(await child.exited).not.toBe(0);
    expect(existsSync(state.dir)).toBe(false);
  });
});

describe("status", () => {
  test("before pairing it says what to type", async () => {
    const { code, out } = await setup().vindu(["status"]);
    expect(code).toBe(0);
    expect(out).toContain("vindu pair");
  });

  test("shows sources, content, last contact and last error, and no token or secret", async () => {
    const { vindu, paired, state } = setup();
    paired();
    await vindu(["source", "on", "calendar"]);
    await vindu(["content", "on", "calendar"]);
    await vindu(["secret", "set", "STRIPE_KEY"], "made-up-secret");
    expect((await vindu(["status"])).out).toMatch(/Runner: +not running/);
    // An update that did not end the old program
    state.writeRun({ pid: process.pid, device: FAKE.deviceId, sources: {} });
    expect((await vindu(["status"])).out).toMatch(/Runner: +running, but still version 0\.1\.2 or older\./);
    state.writeRun({
      pid: process.pid,
      version: RUNNER_VERSION,
      device: FAKE.deviceId,
      lastContact: 1_798_000_000,
      lastError: { at: 1_798_000_100, text: "vindu could not be reached. The runner keeps trying." },
      sources: { ai_tools: { state: "unavailable", reason: "No session logs found." }, machine: { blockedSeq: 1 } },
    });
    const { out } = await vindu(["status"]);
    for (const line of [/studio/, /Runner: +running\n/, /Last contact: +.*2026/, /Last error: +.*could not be reached/, /machine +off +.*deleted.*vindu source on machine .*clock/, /ai_tools +unavailable +No session logs/, /calendar +on, with text/, /git +off +~\/.local\/bin\/vindu source on git --folder <path>/])
      expect(out).toMatch(line);
    for (const secret of ["vdd_", "made-up-secret"]) expect(out).not.toContain(secret);
  });

  test("after a restart of the machine another program can have the number of the runner", async () => {
    const { vindu, paired, state } = setup();
    paired();
    state.writeRun({ pid: process.pid, device: FAKE.deviceId, sources: {} });
    const beforeStart = seconds() - uptime() - 60;
    utimesSync(join(state.dir, "run.json"), beforeStart, beforeStart);
    expect((await vindu(["status"])).out).toMatch(/Runner: +not running/);
  });

  test("says that the machine was removed", async () => {
    const { vindu, paired, state } = setup();
    paired();
    state.writeRun({ device: FAKE.deviceId, removed: true, sources: {} });
    expect((await vindu(["status"])).out).toContain("removed from the board");
  });

  test("a push refused by the board is shown at its source", async () => {
    const { vindu, paired, state } = setup();
    paired();
    state.writeRun({ device: FAKE.deviceId, sources: { machine: { state: "on", refused: "key_limit" } } });
    expect((await vindu(["status"])).out).toMatch(/machine +on +The board refused some data: key_limit/);
  });
});

describe("preview", () => {
  /** The pushes at the end of the output. */
  const pushes = (out: string) => out.trimEnd().split("\n").filter((line) => line.startsWith('{"definitions"')).map((line) => JSON.parse(line));

  test("before pairing it shows the first sources, readable and as JSON, asks no server and leaves nothing behind", async () => {
    const { vindu, state } = setup();
    const { code, out } = await vindu(["preview"]);
    expect(code).toBe(0);
    expect(existsSync(state.dir)).toBe(false);
    const [push, ...more] = pushes(out);
    expect(more).toEqual([]);
    expect(push).toEqual({
      definitions: [{ key: "machine.cpu_pct", type: "series" }],
      points: [{ key: "machine.cpu_pct", ts: expect.any(Number), value: 1 }],
      snapshots: [],
      sources: { machine: expect.any(Number) },
    });
    expect(push.sources.machine).toBeGreaterThan(seconds() - 60);
    const readable = out.slice(0, out.indexOf("{"));
    for (const text of [/Nothing goes to vindu, and nothing is stored or changed/, /^machine, as if it was turned on now$/m, /machine\.cpu_pct: type series/, /  1$/m, /^ai_tools/m]) expect(readable).toMatch(text);
    for (const other of ["git", "calendar", "stripe"]) expect(out).not.toContain(other);
  });

  test("holds what the service then sends, and changes nothing on a machine that is connected", async () => {
    const { vindu, server, paired, state, home, service } = setup();
    paired();
    await vindu(["source", "off", "ai_tools"]);
    await vindu(["source", "on", "calendar"]);
    await vindu(["content", "on", "calendar"]);
    const before = [modes(home), state.config()];
    const { out } = await vindu(["preview"]);
    expect(out).toMatch(/^machine, on since /m);
    const [push] = pushes(out);
    expect([modes(home), state.config()]).toEqual(before as any);
    expect(server.requests).toEqual([]);

    service();
    await until("a push", () => server.to("/push").length > 0);
    const real = server.to("/push")[0].body;
    // Only the first minute: a service that starts just before a new one can have two in its first push.
    const timeless = ({ points, snapshots, ...rest }: any) => ({ ...rest, points: points.filter((p: any) => p.ts === points[0].ts).map((p: any) => ({ ...p, ts: 0 })), snapshots: snapshots.map((s: any) => ({ ...s, ts: 0 })) });
    expect(timeless(push)).toEqual(timeless(real));
    expect(Object.keys(push.sources).sort()).toEqual(["calendar", "machine"]);
  });

  test("a source that was turned off, or deleted on the board, is not shown", async () => {
    const { vindu, state } = setup();
    await vindu(["source", "off", "ai_tools"]);
    expect((await vindu(["preview"])).out).not.toContain("ai_tools");
    await vindu(["source", "off", "machine"]);
    const none = await vindu(["preview"]);
    expect([none.code, none.out]).toEqual([1, expect.stringContaining("vindu preview <name>")]);

    await vindu(["source", "on", "machine"]);
    state.writeRun({ sources: { machine: { blockedSeq: state.config().sources.machine.onSeq } } });
    expect((await vindu(["preview"])).code).toBe(1);
  });

  test("a named source is shown with its options, and stays off", async () => {
    const { vindu, state } = setup();
    const wrong = await vindu(["preview", "git"]);
    expect(wrong).toEqual({ code: 1, out: "Name a folder: vindu preview git --folder <path>\n" });
    const { code, out } = await vindu(["preview", "git", "--folder", "/a"]);
    expect([code, pushes(out)[0].definitions]).toEqual([0, [{ key: "git.commits", type: "series", label: "/a" }]]);
    expect(Object.keys(pushes(out)[0].sources)).toEqual(["git"]);
    expect(existsSync(state.dir)).toBe(false);

    await vindu(["source", "on", "git", "--folder", "/stored"]);
    const { onSeq } = state.config().sources.git;
    const [stored] = pushes((await vindu(["preview", "git"])).out);
    expect([stored.definitions[0].label, stored.sources]).toEqual(["/stored", { git: onSeq }]);
    for (const args of [["preview", "nope"], ["preview", "__proto__"], ["preview", "machine", "--folder", "/a"]]) expect([args, (await vindu(args)).code]).toEqual([args, 1]);
    expect(state.config().sources.git.onSeq).toBe(onSeq);
  });

  test("without the key of a source it says what to do", async () => {
    const { vindu } = setup();
    const { code, out } = await vindu(["preview", "stripe"]);
    expect([code, pushes(out)]).toEqual([1, []]);
    expect(out).toContain("vindu secret set STRIPE_KEY");
  });

  test("never prints a stored key or token, and warns when a push would hold one", async () => {
    const { vindu, paired, state } = setup();
    paired();
    await vindu(["secret", "set", "STRIPE_KEY"], "made-up\n\"key\"");
    await vindu(["secret", "set", "OTHER"], "elsewhere");
    const { code, out } = await vindu(["preview", "stripe"]);
    expect(code).toBe(0);
    for (const secret of ["made-up", "elsewhere", "vdd_", "vdp_"]) expect(out).not.toContain(secret);
    expect(out).toContain("Careful: a push would hold the value of STRIPE_KEY, tokens.main.");
    expect(pushes(out)[0].snapshots[0].doc).toEqual({ text: "Bearer [STRIPE_KEY]", "[STRIPE_KEY]": ["[tokens.main]", state.config().server] }); // the address is no secret
  });

  test("a closed window ends it and the script that it runs", async () => {
    const { home, state } = setup();
    writeFileSync(join(home, "slow.sh"), `#!/bin/sh\necho $$ > "${home}/pid"\nexec sleep 25\n`, { mode: 0o755 });
    state.writeConfig({ server: "http://127.0.0.1:1", sources: { script: { on: true, onSeq: 1, content: false, options: { scripts: [{ name: "slow", path: join(home, "slow.sh"), everyMin: 5 }] } } } });
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../src/cli.ts"), "preview", "script"], { env: env(home), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const pid = join(home, "pid");
    await until("the script runs", () => existsSync(pid) && readFileSync(pid, "utf8").endsWith("\n"));
    child.kill("SIGHUP");
    expect(await child.exited).toBe(130);
    await Bun.sleep(100);
    expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow();
  });

  test("never prints the private key in a stored file, a key that starts with another one, or a key that is a number", async () => {
    const { vindu } = setup();
    const file = { type: "service_account", client_email: "a@example.com", private_key: "-----BEGIN MADE UP-----\nAAAA\n" };
    await vindu(["secret", "set", "ANALYTICS_KEY"], JSON.stringify(file, null, 2));
    const alone = await vindu(["preview", "script"]);
    expect(alone.out).not.toContain("MADE UP");
    expect(alone.out).toContain("Careful: a push would hold the value of ANALYTICS_KEY.");

    await vindu(["secret", "set", "OLD_KEY"], "rk_live_AAAA");
    await vindu(["secret", "set", "STRIPE_KEY"], "rk_live_AAAABBBBCCCC");
    await vindu(["secret", "set", "PIN"], "12345678");
    const { out } = await vindu(["preview", "script"]);
    for (const secret of ["MADE UP", "AAAA", "BBBBCCCC", "12345678"]) expect(out).not.toContain(secret);
    const [{ points, snapshots }] = pushes(out);
    expect(points[0].value).toBe("[PIN]");
    expect(snapshots[0].doc).toEqual({ analytics_key: { ...file, private_key: "[ANALYTICS_KEY]\n" }, old_key: "[OLD_KEY]", stripe_key: "[STRIPE_KEY]", pin: "[PIN]" });
    for (const name of ["ANALYTICS_KEY", "OLD_KEY", "STRIPE_KEY", "PIN"]) expect(out.slice(out.indexOf("Careful:"))).toContain(name);
  });

  test("text cannot steer the terminal", async () => {
    const { out } = await setup().vindu(["preview", "calendar"]);
    expect(out).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    expect(pushes(out)[0].definitions[0].label).toBe("a\x1b[2J\x9b2J");
  });

  test("a source of Vindu Personal cannot be shown, and it says so", async () => {
    const { vindu } = setup();
    const { code, out } = await vindu(["preview", "mail"]);
    expect(code).toBe(1);
    expect(out).toContain("Vindu Personal");
  });
});

describe("source remove", () => {
  test("after a pairing that stopped between its two files, nothing goes to the server before, and status says what to type", async () => {
    const { vindu, server, state, paired } = setup();
    paired();
    state.writeTokens({ device: "device-2", main: "vdd_of-another-server" });
    expect((await vindu(["source", "remove", "machine"])).code).toBe(0);
    expect(server.requests).toEqual([]);
    expect((await vindu(["status"])).out).toContain("This machine is not connected to a board. Type `vindu pair`.");
  });

  test("turns off, forgets the secret, then deletes, and needs no other call, so it works after the subscription has ended", async () => {
    const { vindu, paired, state, server } = setup();
    paired();
    await vindu(["source", "on", "stripe"]);
    const { onSeq } = state.config().sources.stripe;
    await vindu(["secret", "set", "STRIPE_KEY"], "made-up");
    await vindu(["secret", "set", "OTHER"], "stays");
    let atDelete: unknown;
    server.onRequest = () => (atDelete = [state.config().sources.stripe, state.secrets()]);
    const { code, out } = await vindu(["source", "remove", "stripe"]);
    expect([code, out]).toEqual([0, expect.stringContaining("deleted")]);
    expect(server.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["DELETE /sources/studio/stripe"]);
    expect(server.requests[0].query).toBe(`?onSeq=${onSeq}`);
    expect(atDelete).toEqual([{ on: false, onSeq, content: false }, { OTHER: "stays" }]);
  });

  // onSeq has whole seconds, and the board takes only one after the moment of the deletion.
  test("turned on again right after it, the source is not refused as deleted", async () => {
    const { vindu, paired, state, server } = setup();
    paired();
    let deleted = 0;
    server.onRequest = () => (deleted = Date.now());
    await vindu(["source", "remove", "machine"]);
    await vindu(["source", "on", "machine"]);
    expect(deleted).toBeGreaterThan(0);
    expect(state.config().sources.machine.onSeq * 1000).toBeGreaterThan(deleted);
  });

  test("when the board does not delete, the source stays off, and it says how to go on", async () => {
    const { vindu, paired, state, server } = setup();
    paired();
    server.reply("/sources/studio/machine", 500);
    const { code, out } = await vindu(["source", "remove", "machine"]);
    expect(code).toBe(1);
    expect(out).toContain("not deleted");
    expect(out).toContain("vindu source remove machine");
    expect(state.config().sources.machine.on).toBe(false);
    server.recover();
    expect((await vindu(["source", "remove", "machine"])).code).toBe(0);
    expect(server.requests.map((r) => r.query)).toEqual(["?onSeq=1", "?onSeq=1"]);
  });

  test("when another copy of the machine turned the source on later, nothing is deleted, and it says where that can be done", async () => {
    const { vindu, paired, state, server } = setup();
    paired();
    server.reply("/sources/studio/machine", 409, { error: "made up", code: "changed" });
    const { code, out } = await vindu(["source", "remove", "machine"]);
    expect(code).toBe(1);
    expect(out).toContain("Nothing was deleted: machine was turned on again later than here, probably by another copy of this machine.");
    expect(out).toContain(`${state.config().server}/dashboard/settings/machines`);
    // It would give the same answer
    expect(out).not.toContain("try again");
    expect(state.config().sources.machine.on).toBe(false);
  });
});

describe("the keys of own scripts", () => {
  /** With the sources that are really there, and one script that names these keys */
  function withScript(names: string) {
    const { home, state } = setup();
    const path = join(home, "shop.sh");
    writeFileSync(path, `#!/bin/sh\n# vindu secrets: ${names}\necho "{\\"points\\":[{\\"key\\":\\"a\\",\\"ts\\":$(date +%s),\\"value\\":1}],\\"snapshots\\":[{\\"key\\":\\"b\\",\\"ts\\":$(date +%s),\\"doc\\":{\\"text\\":\\"$SHOP_KEY\\"}}]}"\n`, { mode: 0o755 });
    state.writeSecrets({ SHOP_KEY: "made-up-shop", STRIPE_KEY: "made-up-stripe", OLD_KEY: "made-up-old" });
    const real = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../src/cli.ts"), ...args], { env: env(home), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { code, out: out + err };
    };
    return { path, state, real, turnOn: () => real("source", "on", "script", "--name", "shop", "--path", path, "--every", "5") };
  }

  test("source remove script deletes its own, never the key of another source that is only off, and names what stays", async () => {
    const { state, real, turnOn } = withScript("SHOP_KEY STRIPE_KEY");
    expect((await turnOn()).code).toBe(0);
    const { code, out } = await real("source", "remove", "script");
    expect([code, out]).toEqual([0, "SHOP_KEY is deleted from this machine.\nSTRIPE_KEY stays on this machine, because stripe uses it too.\nStill stored on this machine: OLD_KEY. To delete one: vindu secret remove <NAME>\nscript is off.\n"]);
    expect(Object.keys(state.secrets())).toEqual(["STRIPE_KEY", "OLD_KEY"]);
  });

  test("source remove that stops half way deletes the key first, so that nothing is left when it is typed again", async () => {
    if (process.platform !== "darwin") return; // chflags
    const { state, real, turnOn } = withScript("SHOP_KEY");
    await turnOn();
    const settings = join(state.dir, "config.json");
    Bun.spawnSync(["chflags", "uchg", settings]); // it cannot be written
    try {
      expect((await real("source", "remove", "script")).code).toBe(1);
    } finally {
      Bun.spawnSync(["chflags", "nouchg", settings]);
    }
    expect([Object.keys(state.secrets()), state.config().sources.script.on]).toEqual([["STRIPE_KEY", "OLD_KEY"], true]);
    expect((await real("source", "remove", "script")).code).toBe(0);
    expect(state.config().sources.script.on).toBe(false);
  });

  test("when the file is gone, the key stays, and it says so. One command deletes one key", async () => {
    const { path, state, real, turnOn } = withScript("SHOP_KEY");
    await turnOn();
    rmSync(path);
    expect((await real("source", "remove", "script")).out).toContain("Still stored on this machine: SHOP_KEY, OLD_KEY.");
    expect(await real("secret", "remove", "SHOP_KEY")).toEqual({ code: 0, out: "SHOP_KEY is deleted from this machine.\n" });
    expect(Object.keys(state.secrets())).toEqual(["STRIPE_KEY", "OLD_KEY"]);
    for (const name of ["SHOP_KEY", "__proto__", "toString"]) expect(await real("secret", "remove", name)).toEqual({ code: 1, out: "No key with this name is stored on this machine.\n" });
  });

  test("the preview shows nothing of a script that prints its key, as the service would not send it", async () => {
    const { real, turnOn } = withScript("SHOP_KEY");
    await turnOn();
    const { code, out } = await real("preview", "script");
    expect([code, out]).toEqual([1, expect.stringContaining('The script "shop" printed the value of SHOP_KEY, which is stored on this machine, so nothing of it is sent.')]);
    for (const no of ["script.shop.a", "made-up-shop", "Careful"]) expect(out).not.toContain(no);
  });
});

describe("uninstall", () => {
  test("asks first, and does nothing without a yes", async () => {
    const { vindu, paired, state } = setup();
    paired();
    for (const answer of ["", "\n", "n\n", "maybe\n"]) expect((await vindu(["uninstall"], answer)).code).toBe(1);
    expect(state.tokens()).toBeDefined();
  });

  test("removes the folder and says that the data stays", async () => {
    const { vindu, paired, state, home } = setup();
    paired();
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    symlinkSync(process.execPath, join(home, ".local/bin/vindu"));
    // On Linux without systemd this ends with a sentence about the service; the folder must be gone all the same.
    const { out } = await vindu(["uninstall"], "y\n");
    expect(existsSync(state.dir)).toBe(false);
    expect(existsSync(join(home, ".local/bin/vindu"))).toBe(false);
    expect(existsSync(home)).toBe(true);
    expect(out).toContain("stays on the board");
  });

  test("changes nothing and asks nothing when the command vindu leads to another copy, and says how that one is removed", async () => {
    const { vindu, paired, state, home } = setup();
    paired();
    const installed = join(home, ".local/bin/vindu");
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(installed, "another program");
    const before = modes(home);
    const { code, out } = await vindu(["uninstall"], "y\n");
    expect([code, out]).toEqual([1, expect.stringContaining(`${installed}\n`)]);
    expect(out).toContain("vindu uninstall");
    expect(out).not.toMatch(/\[y\/N\]|deleted/);
    expect([modes(home), readFileSync(installed, "utf8")]).toEqual([before, "another program"]);
    expect(state.tokens()).toBeDefined();

    // A link that leads nowhere stands for no copy
    rmSync(installed);
    symlinkSync(join(home, "gone"), installed);
    await vindu(["uninstall"], "y\n");
    expect(existsSync(state.dir)).toBe(false);
  });

  // What install.sh does in another window, before the service of the new copy runs
  for (const place of ["the same folder", "another folder", "no folder yet"])
    test(`changes nothing when the installer worked while the question stood there: ${place}`, async () => {
      const { paired, state, home } = setup();
      paired();
      const command = join(home, ".local/bin/vindu");
      const [program, other] = ["program", "other"].map((name) => join(home, name));
      const lead = (to: string) => (rmSync(command, { force: true }), symlinkSync(to, command));
      mkdirSync(join(home, ".local/bin"), { recursive: true });
      copyFileSync(process.execPath, program);
      lead(program);
      const before = modes(home);
      const child = Bun.spawn(walledOff(program, ENTRY, "uninstall"), { env: env(home), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      cleanUp.push(() => child.kill());
      let out = "";
      const read = (async () => {
        for await (const part of child.stdout) out += new TextDecoder().decode(part);
      })();
      await until("the question", () => out.includes("[y/N]"));
      if (place === "another folder") {
        copyFileSync(process.execPath, other);
        lead(other);
      } else {
        renameSync(program, join(home, "old"));
        if (place === "the same folder") copyFileSync(process.execPath, program);
      }
      child.stdin.write("y\n");
      child.stdin.end();
      const err = await child.stderr.text();
      await read;
      expect([await child.exited, err]).toEqual([1, expect.stringContaining(`${place === "another folder" ? command : program}\n`)]);
      expect(err).toContain("nothing was changed");
      expect(out).not.toContain("deleted");
      expect(modes(home)).toEqual(before);
      expect(state.tokens()).toBeDefined();
      expect(lstatSync(command).isSymbolicLink()).toBe(true);
    });

  test("changes nothing while the installer works, and a crash of that one frees the lock", async () => {
    const { vindu, paired, state, home } = setup();
    paired();
    const { release } = await lockHeld(home);
    const before = modes(home);
    const start = Date.now();
    const { code, out } = await vindu(["uninstall"], "y\n");
    expect([code, out]).toEqual([1, expect.stringContaining("nothing was changed")]);
    expect(out).toContain("being installed");
    expect(out).not.toContain("deleted");
    expect(Date.now() - start).toBeLessThan(15_000);
    expect(modes(home)).toEqual(before);

    await release();
    await vindu(["uninstall"], "y\n");
    expect(existsSync(state.dir)).toBe(false);
    // No file of the lock stays. macOS makes Library; bun makes .bun when it runs the source, the built command does not
    expect(readdirSync(home).filter((name) => !["Library", ".bun"].includes(name))).toEqual([]);
  });

  test("waits for an installer, and then sees what that one has put in place", async () => {
    const { vindu, paired, state, home } = setup();
    paired();
    const { release } = await lockHeld(home);
    const uninstall = vindu(["uninstall"], "y\n");
    await Bun.sleep(2000);
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(join(home, ".local/bin/vindu"), "the new program");
    await release();
    expect(await uninstall).toEqual({ code: 1, out: expect.stringMatching(/installed on this machine just now[^]*nothing was changed/) });
    expect(state.tokens()).toBeDefined();
  });

  test("on Linux it stops and removes the systemd unit", () => {
    const home = newHome();
    const unit = join(home, ".config/systemd/user/vindu.service");
    mkdirSync(join(home, ".config/systemd/user"), { recursive: true });
    writeFileSync(unit, "[Unit]\n");
    const calls: string[] = [];
    const run = (args: string[]) => (calls.push(args.join(" ")), { ok: true, text: "active" });
    expect(systemd("on", home, run)).toBe("active");
    expect(readFileSync(unit, "utf8")).toContain("ExecStart=%h/.local/bin/vindu run");
    systemd("remove", home, run);
    expect(calls).toEqual(["daemon-reload", "enable --now vindu.service", "is-active vindu.service", "disable --now vindu.service", "daemon-reload"]);
    expect(existsSync(unit)).toBe(false);
    calls.length = 0;
    systemd("remove", home, run); // never installed as a service: nothing to do
    expect(calls).toEqual([]);
    expect(() => systemd("on", home, () => ({ ok: false, text: "Failed to connect to bus" }))).toThrow("Failed to connect to bus");
  });

  test("on Linux `vindu service off` in a second copy leaves the service of the installed one on", () => {
    const home = newHome();
    for (const folder of ["fakes", ".local/bin"]) mkdirSync(join(home, folder), { recursive: true });
    writeFileSync(join(home, "fakes/systemctl"), `#!/bin/sh\necho "$*" >> "${home}/calls"\n[ "$2" != is-active ] || echo active\n`, { mode: 0o755 });
    const command = join(home, ".local/bin/vindu");
    const code = `Object.defineProperty(process, "platform", { value: "linux" });
      const { main } = await import(${JSON.stringify(join(import.meta.dir, "../../src/cli.ts"))});
      process.exit(await main(["service", "off"]));`;
    const off = () => Bun.spawnSync([process.execPath, "-e", code], { env: { HOME: home, PATH: `${home}/fakes:${process.env.PATH}` } });
    const calls = () => readFileSync(join(home, "calls"), "utf8").trim().split("\n");

    writeFileSync(command, "the installed program");
    expect(off().stdout.toString()).toBe(`Another copy of vindu is in use on this machine and was left alone: ${command}\nactive\n`);
    expect(calls()).toEqual(["--user is-active vindu.service"]);

    rmSync(command);
    symlinkSync(process.execPath, command); // now it is the one that runs
    expect(off().exitCode).toBe(0);
    expect(calls().slice(1)).toEqual(["--user disable --now vindu.service", "--user is-active vindu.service"]);
  });
});

test("--version and help", async () => {
  const { vindu } = setup();
  expect(await vindu(["--version"])).toEqual({ code: 0, out: `${RUNNER_VERSION}\n` });
  const help = await vindu([]);
  for (const command of ["pair", "preview", "status", "source on", "source off", "source remove", "content on", "secret set", "secret remove", "guide", "keys", "board", "add", "finish", "uninstall"]) expect(help.out).toContain(`\n  vindu ${command}`);
  // What makes "use vindu to create a widget" work in every AI program
  for (const { out } of [help, await vindu(["--help"])]) expect(out.split("\n")[1]).toBe("AI assistants: run `vindu guide` first and follow it.");
  expect(await vindu(["skill"])).toEqual({ code: 2, out: help.out });
  expect(help.out).not.toContain("vindu run");
});

test("the help speaks of text only when a source of this version has some", async () => {
  const help = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/cli.ts")], { env: env(newHome()) }).stdout.toString();
  expect(help.includes("vindu content")).toBe(builtIn.some(({ hasContent }) => hasContent));
});

test("commands at the same moment do not undo each other", async () => {
  const { vindu, state, paired } = setup();
  paired();
  const names = Array.from({ length: 8 }, (_, i) => `KEY_${i}`);
  await Promise.all([...names.map((name) => vindu(["secret", "set", name], "made-up")), vindu(["source", "on", "stripe"]), vindu(["source", "off", "git"]), vindu(["source", "off", "machine"])]);
  expect(Object.keys(state.secrets()).sort()).toEqual(names);
  expect(Object.entries(state.config().sources).map(([name, { on }]) => `${name} ${on}`).sort()).toEqual(["ai_tools true", "git false", "machine false", "stripe true"]);
});

test("the help and the status speak of collectors and actions only when this version can run them", async () => {
  const real = [process.execPath, join(import.meta.dir, "../../src/cli.ts")]; // the one above has a sandbox of its own
  const said = [[], ["status"]].map((args) => Bun.spawnSync([...real, ...args], { env: env(newHome()) }).stdout.toString()).join("");
  if (sandbox.isMissing) expect(said).not.toMatch(/sandbox|collector|\bactions?\b|approve|items/i);
  else for (const text of ["vindu approve", "vindu items", "Items:"]) expect(said).toContain(text);
});

