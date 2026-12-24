import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE, FakeServer } from "../../scripts/fake-server";
import { State } from "../../src/state";
import { newHome } from "../core/helpers";

setDefaultTimeout(60_000);

const cleanUp: (() => unknown)[] = [];
afterEach(async () => {
  for (const end of cleanUp.splice(0)) await end();
});

async function until(what: string, check: () => boolean) {
  for (const end = Date.now() + 20_000; !check(); await Bun.sleep(100)) if (Date.now() > end) throw new Error(`waited 20 s for ${what}`);
}

/** The real command with the real sources, a made-up home and a paired machine. */
function machine() {
  const home = realpathSync(newHome());
  const server = new FakeServer();
  const listener = server.listen();
  cleanUp.push(() => listener.stop(true));
  const state = new State(join(home, ".vindu"));
  state.writeTokens({ device: FAKE.deviceId, main: FAKE.main });
  state.writeConfig({ server: listener.url.origin, device: { id: FAKE.deviceId, name: FAKE.name, email: FAKE.email }, sources: {} });
  const start = (args: string[]) => Bun.spawn([process.execPath, join(import.meta.dir, "../../src/cli.ts"), ...args], { env: { PATH: process.env.PATH, HOME: home }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  async function vindu(...args: string[]) {
    const child = start(args);
    const [out, err] = await Promise.all([child.stdout.text(), child.stderr.text()]);
    return { code: await child.exited, out: out + err };
  }
  const path = join(home, "hidden-place/made-up.sh");
  const folder = join(home, "hidden-projects");
  mkdirSync(join(home, "hidden-place"));
  mkdirSync(join(folder, "shop"), { recursive: true });
  Bun.spawnSync(["git", "init", "-q", join(folder, "shop")]);
  Bun.spawnSync(["git", "-C", join(folder, "shop"), "config", "user.email", "me@example.com"]);
  return { home, server, state, start, vindu, path, folder };
}

test("status lists the folders and the scripts of a source that is on, and nothing of one that is off", async () => {
  const { vindu, path, folder } = machine();
  writeFileSync(path, "#!/bin/sh\necho '{}'\n", { mode: 0o755 });
  for (const args of [["git", "--folder", folder], ["script", "--name", "reading", "--path", path, "--every", "7"]]) expect(await vindu("source", "on", ...args)).toMatchObject({ code: 0 });
  const { out } = await vindu("status");
  expect(out).toMatch(new RegExp(`git +on\n +${folder}\n`));
  expect(out).toContain(`reading: ${path}, every 7 minutes`);
  await vindu("source", "off", "git");
  expect((await vindu("status")).out).not.toContain(folder);
});

test("no folder, path or interval is in a request, and the reason of a failed script stays here", async () => {
  const { server, state, start, vindu, path, folder, home } = machine();
  writeFileSync(path, "#!/bin/sh\necho hidden-words >&2\necho not JSON\n", { mode: 0o755 });
  await vindu("source", "on", "git", "--folder", folder);
  await vindu("source", "on", "script", "--name", "reading", "--path", path, "--every", "7");
  const service = start(["run"]);
  cleanUp.push(() => (service.kill(), service.exited));
  const states = () => Object.fromEntries((server.to("/runner/next").at(-1)?.body.sources ?? []).map((s: any) => [s.name, s.state]));
  await until("the first data", () => server.to("/push").some((r) => r.body.points.some((p: any) => p.key === "git.repo_1.commits")));
  await until("the state of the script", () => state.run().sources.script?.state === "error");
  await vindu("source", "on", "machine"); // changed settings are reported at once
  await until("the report", () => states().script === "error");
  const sent = JSON.stringify(server.requests);
  for (const text of [home, "hidden-", "made-up.sh", "every", "reading"]) expect(sent).not.toContain(text);

  const { out } = await vindu("status");
  expect(out).toMatch(/script +error +The script "reading" printed something that is not a JSON object/);
  const log = await Bun.file(join(state.dir, "log/vindu.log")).text();
  expect(log).toContain('The script "reading" printed');
  expect(log).toContain("hidden-words");
});

test("a script ends with the service, together with the programs it started", async () => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    const { home, start, vindu, path } = machine();
    const file = join(home, "pids");
    writeFileSync(path, `#!/bin/sh\nsleep 60 &\necho "$$ $!" > "$HOME/pids"\nwait\n`, { mode: 0o755 });
    await vindu("source", "on", "script", "--name", "slow", "--path", path, "--every", "1");
    const service = start(["run"]);
    cleanUp.push(() => (service.kill("SIGKILL"), service.exited));
    await until("the script", () => existsSync(file) && readFileSync(file, "utf8").endsWith("\n"));
    const pids = readFileSync(file, "utf8").trim().split(" ").map(Number);
    cleanUp.push(() => pids.forEach((pid) => runs(pid) && process.kill(pid, "SIGKILL")));
    expect(pids.map(runs)).toEqual([true, true]);
    service.kill(signal);
    await service.exited;
    await until(`the end of the script after ${signal}`, () => !pids.some(runs));
  }
});

function runs(pid: number) {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}
