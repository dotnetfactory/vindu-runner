import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { FAKE, FakeServer } from "../../scripts/fake-server";
import { systemd } from "../../src/cli";
import { RUNNER_VERSION } from "../../src/protocol";
import { sandbox } from "../../src/sandbox";
import { sources as builtIn } from "../../src/sources";
import { State } from "../../src/state";
import { modes, newHome } from "./helpers";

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
    const child = Bun.spawn([process.execPath, ENTRY, ...args], { env: env(home), stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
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
    state.writeTokens({ device: FAKE.deviceId, main: FAKE.main, deep: FAKE.deep });
    const first = { on: true, onSeq: 1, content: false };
    state.writeConfig({ server: address, device: { id: FAKE.deviceId, name: FAKE.name, email: FAKE.email }, sources: { machine: first, ai_tools: first } });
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
    for (const text of ["K7QM-42XD", "https://www.vindu.day/link", FAKE.name, FAKE.email, "machine, ai_tools", "vindu source on git --folder <path>"]) expect(out).toContain(text);
    expect(out).not.toContain("vdd_");
    expect(out).not.toContain("vdp_");

    expect(server.to("/pair")[0].body).toEqual({ kind: "device", hostname: expect.any(String), os: process.platform === "darwin" ? "macos" : "linux", arch: process.arch, runnerVersion: RUNNER_VERSION });
    const polls = server.to("/pair/status");
    expect(polls.map((p) => p.body)).toEqual([{ secret: FAKE.secret }, { secret: FAKE.secret }]);
    expect(polls[1].at - polls[0].at).toBeGreaterThanOrEqual(1);
    expect(state.tokens()).toEqual({ device: FAKE.deviceId, main: FAKE.main, deep: FAKE.deep });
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
    expect(out).toContain("  vindu source on ai_tools\n");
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
    expect(out).toContain("  vindu source on ai_tools\n");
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

describe("secret set", () => {
  test("reads standard input to the end, so a file can be given, and never shows it", async () => {
    const { vindu, state } = setup();
    const file = '{\n  "private_key": "made-up"\n}';
    const { code, out } = await vindu(["secret", "set", "ANALYTICS_KEY"], file + "\n");
    expect(code).toBe(0);
    expect(out).not.toContain("made-up");
    expect(state.secrets()).toEqual({ ANALYTICS_KEY: file });
    expect((await vindu(["secret", "set", "EMPTY"], "\n")).code).toBe(1);
    expect((await vindu(["secret", "set", "ANALYTICS_KEY", "made-up"])).code).toBe(2);
  });

  test("in a terminal the typed value is not shown", async () => {
    const { home, state } = setup();
    let screen = "";
    const terminal = new Bun.Terminal({ cols: 80, rows: 24, data: (_, data) => void (screen += new TextDecoder().decode(data)) });
    cleanUp.push(() => terminal.close());
    const child = Bun.spawn([process.execPath, ENTRY, "secret", "set", "STRIPE_KEY"], { env: env(home), terminal });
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
    state.writeRun({
      pid: process.pid,
      device: FAKE.deviceId,
      lastContact: 1_798_000_000,
      lastError: { at: 1_798_000_100, text: "vindu could not be reached. The runner keeps trying." },
      sources: { ai_tools: { state: "unavailable", reason: "No session logs found." }, machine: { blockedSeq: 1 } },
    });
    const { out } = await vindu(["status"]);
    for (const line of [/studio/, /Runner: +running/, /Last contact: +.*2026/, /Last error: +.*could not be reached/, /machine +off +.*deleted.*vindu source on machine .*clock/, /ai_tools +unavailable +No session logs/, /calendar +on, with text/, /git +off +vindu source on git --folder <path>/])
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
    const { vindu, paired } = setup();
    paired();
    await vindu(["secret", "set", "STRIPE_KEY"], "made-up\n\"key\"");
    await vindu(["secret", "set", "OTHER"], "elsewhere");
    const { code, out } = await vindu(["preview", "stripe"]);
    expect(code).toBe(0);
    for (const secret of ["made-up", "elsewhere", "vdd_", "vdp_"]) expect(out).not.toContain(secret);
    expect(out).toContain("Careful: a push would hold the value of STRIPE_KEY, tokens.main.");
    expect(pushes(out)[0].snapshots[0].doc).toEqual({ text: "Bearer [STRIPE_KEY]", "[STRIPE_KEY]": ["[tokens.main]"] });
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
    writeFileSync(join(home, ".local/bin/vindu"), "the program");
    // On Linux without systemd this ends with a sentence about the service; the folder must be gone all the same.
    const { out } = await vindu(["uninstall"], "y\n");
    expect(existsSync(state.dir)).toBe(false);
    expect(existsSync(join(home, ".local/bin/vindu"))).toBe(false);
    expect(existsSync(home)).toBe(true);
    expect(out).toContain("stays on the board");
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
});

test("--version and help", async () => {
  const { vindu } = setup();
  expect(await vindu(["--version"])).toEqual({ code: 0, out: `${RUNNER_VERSION}\n` });
  const help = await vindu([]);
  for (const command of ["pair", "preview", "status", "source on", "source off", "source remove", "content on", "secret set", "uninstall"]) expect(help.out).toContain(`vindu ${command}`);
  expect(help.out).not.toContain("vindu run");
});

test("the help speaks of text only when a source of this version has some", async () => {
  const help = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/cli.ts")], { env: env(newHome()) }).stdout.toString();
  expect(help.includes("vindu content")).toBe(builtIn.some(({ hasContent }) => hasContent));
});

test("the help and the status speak of collectors and actions only when this version can run them", async () => {
  const real = [process.execPath, join(import.meta.dir, "../../src/cli.ts")]; // the one above has a sandbox of its own
  const said = [[], ["status"]].map((args) => Bun.spawnSync([...real, ...args], { env: env(newHome()) }).stdout.toString()).join("");
  if (sandbox.isMissing) expect(said).not.toMatch(/sandbox|collector|\bactions?\b|approve|items/i);
  else for (const text of ["vindu approve", "vindu items", "Items:"]) expect(said).toContain(text);
});

