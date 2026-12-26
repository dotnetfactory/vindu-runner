// The Mac app without a virtual machine, an Apple key or a login item: signed ad hoc, and the real signing steps with stand-ins
// for the programs that reach another machine or Apple. run.sh runs these and then the machine test.
import { afterAll, beforeAll, describe, expect, onTestFinished, setDefaultTimeout, test } from "bun:test";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DEEP_SOURCES, MAC_SOURCES_SHIPPED, RUNNER_VERSION } from "../../src/protocol";
import { LOCK_NOW, newHome, walledOff } from "../core/helpers";

setDefaultTimeout(120_000);

const RUNNER = join(import.meta.dir, "../..");
/** codesign, plutil and ditto are only on a Mac. run.sh fails on anything else. */
const onMac = describe.if(process.platform === "darwin" && process.arch === "arm64");

async function run(command: string[], env: Record<string, string> = {}, input = "") {
  const child = Bun.spawn(command, { cwd: tmpdir(), env: { PATH: process.env.PATH!, HOME: "/nonexistent", ...env }, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([child.stdout.text(), child.stderr.text()]);
  return { code: await child.exited, out: out + err };
}

function script(path: string, text: string) {
  writeFileSync(path, `#!/bin/bash\n${text}\n`);
  chmodSync(path, 0o755);
}

/** A copy of what the app is built from, so a test can change it, and none leaves a file with the release name in the real dist folder. */
function copySources(folder: string): string {
  const runner = join(folder, "runner");
  const copy = (from: string, to: string) => cpSync(from, to, { recursive: true, filter: (path) => !["node_modules", "dist", ".build"].includes(basename(path)) });
  copy(RUNNER, runner);
  // In the public repository it is inside this folder, in our own one beside it.
  if (!existsSync(join(runner, "runner-personal"))) copy(join(RUNNER, "../runner-personal"), join(folder, "runner-personal"));
  return runner;
}

const files = (app: string) => readdirSync(app, { recursive: true }).map(String).filter((f) => statSync(join(app, f)).isFile()).sort();
const PERSONAL = "Contents/Helpers/VinduPersonal.app";
/** In the compiled second program: every address it can send to. */
const ADDRESS = /https?:\/\/[\x21-\x7e]+/g;

const JOB = `gui/${process.getuid!()}/day.vindu.runner`;
/** The process that macOS runs as the service of vindu, whichever copy that is. */
const servicePid = async () => /^\tpid = (\d+)$/m.exec((await run(["launchctl", "print", JOB])).out)?.[1];
/** Has macOS run this program under the name of vindu's service, for one test. False when that name is taken: a vindu is installed on this Mac. */
async function startService(...program: string[]): Promise<boolean> {
  const plist = join(newHome(), "day.vindu.runner.plist");
  writeFileSync(plist, JSON.stringify({ Label: "day.vindu.runner", ProgramArguments: program, RunAtLoad: true }));
  await run(["plutil", "-convert", "xml1", plist]);
  if ((await run(["launchctl", "bootstrap", dirname(JOB), plist])).code !== 0) return false;
  onTestFinished(() => void Bun.spawnSync(["launchctl", "bootout", JOB]));
  for (const end = Date.now() + 20_000; !(await servicePid()) && Date.now() < end; ) await Bun.sleep(100);
  return true;
}
const launchdHas = (name: string) => process.platform === "darwin" && Bun.spawnSync(["launchctl", "print", name]).success;
/** Nobody signed in at the screen: then macOS runs no such service at all. */
const hasServices = launchdHas(dirname(JOB));
const isNameFree = hasServices && !launchdHas(JOB);

const json = async (file: string) => JSON.parse((await run(["plutil", "-convert", "json", "-o", "-", file])).out);

onMac("the app", () => {
  const folder = mkdtempSync(join(tmpdir(), "vindu-app-"));
  const app = join(folder, "VinduRunner.app");
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  beforeAll(async () => {
    const { code, out } = await run(["bash", join(RUNNER, "macos/build.sh"), "--ad-hoc", folder]);
    expect([code, out]).toEqual([0, expect.any(String)]);
  });

  test("has an intact signature with the hardened runtime, and allow-jit is the only entitlement", async () => {
    expect(await run(["codesign", "--verify", "--strict", app])).toEqual({ code: 0, out: "" });
    const { out } = await run(["codesign", "-dv", app]);
    expect(out).toContain("Identifier=day.vindu.runner\n");
    expect(out).toMatch(/flags=\S*\(.*\bruntime\b.*\)/);
    const entitlements = Bun.spawnSync(["codesign", "-d", "--entitlements", "-", "--xml", app]).stdout;
    const read = Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", "-"], { stdin: entitlements }).stdout.toString();
    expect(JSON.parse(read)).toEqual({ "com.apple.security.cs.allow-jit": true });
  });

  test("holds these files and nothing else", () => {
    expect(files(app).filter((file) => !file.startsWith(PERSONAL))).toEqual([
      "Contents/Info.plist",
      "Contents/Library/LaunchAgents/day.vindu.runner.plist",
      "Contents/MacOS/vindu",
      "Contents/Resources/after-install.sh",
      "Contents/_CodeSignature/CodeResources",
    ]);
  });

  test("shows no Dock icon and has no text that asks for access to files", async () => {
    expect(await json(join(app, "Contents/Info.plist"))).toEqual({
      CFBundleIdentifier: "day.vindu.runner",
      CFBundleName: "VinduRunner",
      CFBundleDisplayName: "Vindu Runner",
      CFBundleExecutable: "vindu",
      CFBundlePackageType: "APPL",
      CFBundleShortVersionString: RUNNER_VERSION,
      CFBundleVersion: RUNNER_VERSION,
      LSMinimumSystemVersion: "13.0",
      LSUIElement: true,
    });
  });

  test("its login agent starts the program inside the app, keeps it alive and writes its output nowhere", async () => {
    expect(await json(join(app, "Contents/Library/LaunchAgents/day.vindu.runner.plist"))).toEqual({
      Label: "day.vindu.runner",
      BundleProgram: "Contents/MacOS/vindu",
      ProgramArguments: ["vindu", "run"],
      RunAtLoad: true,
      KeepAlive: true,
    });
  });

  test("the program runs under the hardened runtime, also the part that talks to macOS about the login item", async () => {
    const program = join(app, "Contents/MacOS/vindu");
    expect(await run([program, "--version"])).toEqual({ code: 0, out: `${RUNNER_VERSION}\n` });
    const { code, out } = await run([program, "service", "status"]);
    expect([code, out]).toEqual([0, expect.stringMatching(/^(not found|not registered|enabled|requires approval)\n$/)]);
  });

  test("vindu uninstall removes the app, the command and the settings, and nothing beside them", async () => {
    // Only the program, without the agent's file: it has no login item, and it ends no program that is not its own.
    const home = newHome();
    const own = join(home, "Applications/VinduRunner.app");
    const second = join(home, "Applications/VinduPersonal.app");
    for (const each of [own, second]) mkdirSync(join(each, "Contents/MacOS"), { recursive: true });
    copyFileSync(join(app, "Contents/MacOS/vindu"), join(own, "Contents/MacOS/vindu"));
    script(join(second, "Contents/MacOS/login-item"), `echo "$* $(${LOCK_NOW})" >> "${home}/asked"; [ ! -e "${home}/refuse" ] || { echo "macOS refused" >&2; exit 1; }`);
    writeFileSync(join(home, "Applications/Other"), "");
    mkdirSync(join(home, ".vindu"));
    writeFileSync(join(home, ".vindu/config.json"), "{}");
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    for (const name of ["vindu", "other"]) script(join(home, ".local/bin", name), `exec "${own}/Contents/MacOS/vindu" "$@"`);

    const command = join(home, ".local/bin/vindu");
    expect((await run(walledOff(command, "uninstall"), { HOME: home }, "n\n")).code).toBe(1);
    expect([existsSync(own), existsSync(command), existsSync(join(home, "asked"))]).toEqual([true, true, false]);

    // Without its login item gone, the app must stay: launchd would start nothing for ever.
    writeFileSync(join(home, "refuse"), "");
    expect(await run(walledOff(command, "uninstall"), { HOME: home }, "y\n")).toEqual({ code: 1, out: expect.stringContaining("macOS refused") });
    expect([existsSync(own), existsSync(second), existsSync(command)]).toEqual([true, true, true]);
    rmSync(join(home, "refuse"));

    const { code, out } = await run(walledOff(command, "uninstall"), { HOME: home }, "y\n");
    expect([code, out]).toEqual([0, expect.stringContaining("stays on the board")]);
    // No installer can begin while it works
    expect(readFileSync(join(home, "asked"), "utf8")).toBe("off locked\noff locked\n");
    rmSync(join(home, "asked"));
    expect(readdirSync(home, { recursive: true }).map(String).sort()).toEqual([".local", ".local/bin", ".local/bin/other", "Applications", "Applications/Other"]);
  });

  /** Only the program, as in the test above. */
  function copyOfApp() {
    const home = newHome();
    const program = join(home, "Applications/VinduRunner.app/Contents/MacOS/vindu");
    mkdirSync(dirname(program), { recursive: true });
    copyFileSync(join(app, "Contents/MacOS/vindu"), program);
    return { home, program };
  }

  // On a Mac with a real vindu that one is the other copy, and it must go on.
  test.if(hasServices)("vindu uninstall changes nothing while another copy runs, and says so", async () => {
    await startService("/bin/sleep", "600");
    const pid = await servicePid();
    expect(pid).toBeTruthy();
    // All copies of one account share these.
    const { home, program } = copyOfApp();
    const shared = [".vindu/config.json", ".vindu/tokens.json", ".vindu/secrets.json"].map((name) => join(home, name));
    for (const file of shared) (mkdirSync(dirname(file), { recursive: true }), writeFileSync(file, "{}"));
    // Without the command vindu, which would name the installed copy
    for (const command of [[process.execPath, join(RUNNER, "src/cli.ts")], [program]]) {
      const { code, out } = await run([...command, "uninstall"], { HOME: home }, "y\n");
      expect(await servicePid()).toBe(pid);
      expect([code, out]).toEqual([1, expect.stringMatching(/Another copy of vindu runs on this Mac[^]*nothing was changed/)]);
      expect(out).not.toContain("deleted");
      for (const file of [program, ...shared]) expect(existsSync(file)).toBe(true);
    }
  });

  // launchd knows no program here, as in the seconds before it starts one again
  test("vindu uninstall changes nothing when the installer put another copy in place, also while that one does not run", async () => {
    const { program } = copyOfApp();
    const { home, app: other, command, install, calls } = installed("not found");
    expect((await install()).code).toBe(0);
    const asked = calls();
    const config = join(home, ".vindu/config.json");
    mkdirSync(dirname(config));
    writeFileSync(config, "{}");
    const uninstall = () => run(walledOff(program, "uninstall"), { HOME: home }, "y\n");
    const { code, out } = await uninstall();
    expect([code, out]).toEqual([1, expect.stringContaining(`${other}/Contents/MacOS/vindu\n`)]);
    expect(out).toContain("vindu uninstall");
    expect(out).not.toMatch(/\[y\/N\]|deleted/);
    for (const file of [program, command, config, other]) expect(existsSync(file)).toBe(true);
    expect(calls()).toEqual(asked);

    // Moved or deleted by hand: the command leads nowhere, and must not keep a copy that is left from cleaning up
    rmSync(other, { recursive: true });
    expect((await uninstall()).code).toBe(0);
    for (const file of [program, command, config]) expect(existsSync(file)).toBe(false);
  });

  test("vindu service off in a second copy leaves the helper for the personal sources alone", async () => {
    const { program } = copyOfApp();
    const { home, app: other, install } = installed("not found");
    const loginItem = join(dirname(program), "../../../VinduPersonal.app/Contents/MacOS/login-item");
    mkdirSync(dirname(loginItem), { recursive: true });
    script(loginItem, `echo "$*" >> "${home}/asked"`);
    const off = () => run(walledOff(program, "service", "off"), { HOME: home });
    expect((await off()).code).toBe(0); // no other copy yet
    expect(readFileSync(join(home, "asked"), "utf8")).toBe("off\n");
    rmSync(join(home, "asked"));

    expect((await install()).code).toBe(0);
    expect(await off()).toEqual({ code: 0, out: expect.stringContaining(`was left alone: ${other}/Contents/MacOS/vindu\n`) });
    expect(existsSync(join(home, "asked"))).toBe(false);
  });

  test("vindu uninstall keeps the settings and the new app when the installer works while the service ends", async () => {
    const { home, program } = copyOfApp();
    const config = join(home, ".vindu/config.json");
    mkdirSync(dirname(config));
    writeFileSync(config, "{}");
    const loginItem = join(home, "Applications/VinduPersonal.app/Contents/MacOS/login-item");
    mkdirSync(dirname(loginItem), { recursive: true });
    // The last step of ending the service
    script(loginItem, `mv "${program}" "${home}/old" && cp "${home}/old" "${program}"; exit "$(cat "${home}/code")"`);
    // Also when macOS refuses that step
    for (const answer of [0, 1]) {
      writeFileSync(join(home, "code"), String(answer));
      const { code, out } = await run(walledOff(program, "uninstall"), { HOME: home }, "y\n");
      expect([code, out]).toEqual([1, expect.stringContaining("were kept")]);
      expect(out).toContain("vindu service on");
      expect(out).not.toContain("deleted");
      for (const file of [program, config]) expect(existsSync(file)).toBe(true);
    }
  });

  test("vindu uninstall changes nothing when launchd starts another copy only after the first look at it", async () => {
    const { home, program } = copyOfApp();
    const config = join(home, ".vindu/config.json");
    mkdirSync(dirname(config));
    writeFileSync(config, "{}");
    // Seen once, as a program that ends again and again
    script(join(home, "launchctl"), `echo >> "${home}/looks"; [ "$(wc -l < "${home}/looks")" -ne 2 ] || printf '\\tpid = ${process.pid}\\n'`);
    const { code, out } = await run(walledOff("/usr/bin/env", `PATH=${home}:${process.env.PATH}`, program, "uninstall"), { HOME: home }, "y\n");
    expect([code, out]).toEqual([1, expect.stringMatching(/Another copy of vindu is in use on this Mac[^]*nothing was changed/)]);
    expect(out).not.toContain("deleted");
    for (const file of [program, config]) expect(existsSync(file)).toBe(true);
  });

  test.if(isNameFree)("vindu uninstall ends its own program when macOS has no login item for it but still runs it", async () => {
    const { home, program } = copyOfApp();
    expect(await startService("/usr/bin/env", `HOME=${home}`, program, "run")).toBe(true);
    const pid = Number(await servicePid());
    const { code, out } = await run([program, "uninstall"], { HOME: home }, "y\n");
    expect([code, out]).toEqual([0, expect.not.stringContaining("Another copy")]);
    expect((await run(["launchctl", "print", JOB])).code).not.toBe(0);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  test("vindu uninstall gives macOS some seconds to end the program, and says so when it still runs", async () => {
    for (const [looks, code] of [[3, 0], [1e9, 1]]) {
      const { home, program } = copyOfApp();
      const config = join(home, ".vindu/config.json");
      mkdirSync(dirname(config));
      writeFileSync(config, "{}");
      // The program that asks stands for the one of the service, because it is the same file. After "bootout" it is there for some more looks
      script(join(home, "launchctl"), `case $1 in bootout) touch "${home}/ended" ;; *) [ ! -e "${home}/ended" ] || echo >> "${home}/looks"; [ "$(cat "${home}/looks" 2> /dev/null | wc -l)" -ge ${looks} ] || printf '\\tpid = %s\\n' $PPID ;; esac`);
      const result = await run(walledOff("/usr/bin/env", `PATH=${home}:${process.env.PATH}`, program, "uninstall"), { HOME: home }, "y\n");
      expect([result.code, result.out]).toEqual([code, code ? expect.stringContaining("macOS did not end the program") : expect.not.stringContaining("not fully removed")]);
      expect(existsSync(join(home, "ended"))).toBe(true);
      expect(existsSync(program)).toBe(code === 1);
    }
  });

  test("an app that cannot be removed is named, with what to do", async () => {
    const home = newHome();
    const own = join(home, "Applications/VinduRunner.app");
    mkdirSync(join(own, "Contents/MacOS"), { recursive: true });
    copyFileSync(join(app, "Contents/MacOS/vindu"), join(own, "Contents/MacOS/vindu"));
    chmodSync(join(own, "Contents/MacOS"), 0o555);
    const { code, out } = await run(walledOff(join(own, "Contents/MacOS/vindu"), "uninstall"), { HOME: home }, "y\n");
    chmodSync(join(own, "Contents/MacOS"), 0o755);
    expect([code, out]).toEqual([1, expect.stringContaining("Trash")]);
    expect(out).toContain(own);
  });
});

/** The app for the personal sources. When this version ships none of them, only the first test is left. */
onMac("the second app", () => {
  /** Builds the app with this list in protocol.ts. */
  async function build(list: readonly string[]) {
    const folder = newHome();
    const runner = copySources(folder);
    const protocol = join(runner, "src/protocol.ts");
    const text = readFileSync(protocol, "utf8");
    const changed = text.replace(/(export const MAC_SOURCES_SHIPPED\b[^=]*= )[^;]*;/, `$1${JSON.stringify(list)};`);
    if (list.join() !== MAC_SOURCES_SHIPPED.join()) expect(changed).not.toBe(text);
    writeFileSync(protocol, changed);
    symlinkSync(join(RUNNER, "node_modules"), join(runner, "node_modules"));
    expect(await run(["bash", join(runner, "macos/build.sh"), "--ad-hoc", folder])).toEqual({ code: 0, out: expect.any(String) });
    return join(folder, "VinduRunner.app");
  }

  test("is not there when the list of this version is empty", async () => {
    const app = await build([]);
    expect(existsSync(join(app, PERSONAL))).toBe(false);
    expect((await run(["codesign", "--verify", "--strict", app])).code).toBe(0);
  });

  for (const list of [DEEP_SOURCES, DEEP_SOURCES.slice(1, 3)]) {
    test(`holds the list ${list.join()}, no entitlement and nothing more than it needs`, async () => {
      const app = join(await build(list), PERSONAL);
      expect(files(app)).toEqual(["Contents/Info.plist", "Contents/Library/LaunchAgents/day.vindu.personal.plist", "Contents/MacOS/login-item", "Contents/MacOS/vindu-personal", "Contents/_CodeSignature/CodeResources"]);
      expect(await json(join(app, "Contents/Info.plist"))).toEqual({
        CFBundleIdentifier: "day.vindu.personal",
        CFBundleName: "VinduPersonal",
        CFBundleDisplayName: "Vindu Personal",
        CFBundleExecutable: "vindu-personal",
        CFBundlePackageType: "APPL",
        CFBundleShortVersionString: RUNNER_VERSION,
        CFBundleVersion: RUNNER_VERSION,
        LSMinimumSystemVersion: "13.0",
        LSUIElement: true,
        VinduSources: [...list],
      });
      // No argument: a program with folders must take no orders. Not kept alive, so it holds the folders open for a second only.
      expect(await json(join(app, "Contents/Library/LaunchAgents/day.vindu.personal.plist"))).toEqual({
        Label: "day.vindu.personal",
        BundleProgram: "Contents/MacOS/vindu-personal",
        ProgramArguments: ["vindu-personal"],
        RunAtLoad: true,
        StartInterval: 900,
      });
      expect(await run(["codesign", "--verify", "--strict", "--deep", app])).toEqual({ code: 0, out: "" });
      for (const [path, id] of [[app, "day.vindu.personal"], [join(app, "Contents/MacOS/login-item"), "day.vindu.personal.login-item"]]) {
        const { out } = await run(["codesign", "-dv", path]);
        expect(out).toContain(`Identifier=${id}\n`);
        expect(out).toMatch(/flags=\S*\(.*\bruntime\b.*\)/);
        expect(Bun.spawnSync(["codesign", "-d", "--entitlements", "-", "--xml", path]).stdout.toString()).toBe("");
      }
    });
  }

  test("an app signed ad hoc sends to a stand-in on this Mac and nowhere else", async () => {
    const program = readFileSync(join(await build(DEEP_SOURCES), PERSONAL, "Contents/MacOS/vindu-personal"), "latin1");
    expect(program.match(ADDRESS)).toEqual(["http://127.0.0.1:8787"]);
  });

  test("the program takes no argument, says nothing, and has no way to start a program, load code or open a panel", async () => {
    const app = join(await build(DEEP_SOURCES), PERSONAL);
    const program = join(app, "Contents/MacOS/vindu-personal");
    for (const word of ["on", "--help", "mail", "--test"]) expect(await run([program, word])).toEqual({ code: 2, out: "" });
    const { out: uses } = await run(["nm", "-u", program]);
    expect(uses).toContain("_sqlite3_open_v2");
    expect(uses).not.toMatch(/OpenPanel|_posix_spawn|_execv|_fork\b|_system\b|_popen|_dlopen|NSTask|_sqlite3_(enable_)?load_extension/);
    const { out: libraries } = await run(["otool", "-L", program]);
    for (const line of libraries.trim().split("\n").slice(1)) expect(line.trim()).toMatch(/^\/(usr\/lib|System\/Library)\//);
    expect(libraries).not.toContain("AppKit");
  });
});

onMac("the login item", () => {
  /** `vindu service on|off`, in a process where macOS says no to that and then answers with this status. It never asks the real macOS. */
  const refused = (status: number, action = "on", env: Record<string, string> = {}) =>
    run([process.execPath, "-e", `
      import { dlopen, JSCallback } from "bun:ffi";
      import { main } from ${JSON.stringify(join(RUNNER, "src/cli.ts"))};
      dlopen("/System/Library/Frameworks/ServiceManagement.framework/ServiceManagement", { SMAppServiceErrorDomain: { args: [], returns: "ptr" } });
      const c = (text) => Buffer.from(text + "\\0");
      const { symbols: objc } = dlopen("/usr/lib/libobjc.A.dylib", {
        objc_getClass: { args: ["ptr"], returns: "ptr" },
        sel_registerName: { args: ["ptr"], returns: "ptr" },
        class_replaceMethod: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "ptr" },
      });
      const answer = (method, returns, value) => {
        const { ptr } = new JSCallback(() => value, { args: ["ptr", "ptr", "ptr"], returns });
        if (!objc.class_replaceMethod(objc.objc_getClass(c("SMAppService")), objc.sel_registerName(c(method)), ptr, c(""))) throw new Error("no method " + method);
      };
      for (const method of ["registerAndReturnError:", "unregisterAndReturnError:"]) answer(method, "bool", false);
      answer("status", "i64", ${status});
      process.exit(await main(["service", ${JSON.stringify(action)}]));`], env);

  test("is on when macOS refuses to add it because it is there already", async () => {
    expect(await refused(1)).toEqual({ code: 0, out: "enabled\n" });
  });

  test("is an error when macOS refuses and it is not on", async () => {
    expect(await refused(0)).toEqual({ code: 1, out: expect.stringContaining("macOS refused to add the login item") });
    expect(await refused(2)).toEqual({ code: 1, out: expect.stringContaining("System Settings") });
  });

  // For macOS every copy of the app is the same one: it says "enabled" to each, and any of them can turn off the one that runs.
  test.if(hasServices)("macOS is not asked to remove it while another copy runs", async () => {
    await startService("/bin/sleep", "600");
    expect(await refused(1, "off")).toEqual({ code: 0, out: expect.stringMatching(/Another copy of vindu is in use[^]*\nenabled\n$/) });
  });

  test("macOS is not asked to remove it when the installer put another copy in place, also while that one does not run", async () => {
    const { home, app, install } = installed("not found");
    expect((await install()).code).toBe(0);
    const { code, out } = await refused(1, "off", { HOME: home, PATH: `${home}/fakes:${process.env.PATH}` });
    expect([code, out]).toEqual([0, expect.stringMatching(/^Another copy of vindu[^]*\nenabled\n$/)]);
    expect(out).toContain(app);
  });

  test.if(isNameFree)("without another copy it is asked", async () => {
    expect(await refused(1, "off")).toEqual({ code: 1, out: expect.stringContaining("macOS refused to remove the login item") });
  });
});

/** after-install.sh in an app whose program, like launchctl, only writes down how it was called. */
function installed(status: string) {
  const home = newHome();
  const app = join(home, "My Apps/VinduRunner.app");
  const calls = join(home, "calls");
  for (const folder of ["MacOS", "Resources"]) mkdirSync(join(app, "Contents", folder), { recursive: true });
  cpSync(join(RUNNER, "macos/after-install.sh"), join(app, "Contents/Resources/after-install.sh"));
  script(join(app, "Contents/MacOS/vindu"), `echo "vindu $*" >> "${calls}"\n[ "$*" != "service status" ] || echo "${status}"\n[ "$*" != "service on" ] || { [ -z "$REFUSED" ] || echo "refused, and why" >&2; exit \${REFUSED:-0}; }`);
  mkdirSync(join(home, "fakes"));
  // What launchd says of the service: PIDS are the numbers of its process, one for each look, "-" for none, and the last one stays.
  // The first look is the one before the login item is added
  script(join(home, "fakes/launchctl"), `[ "$1" = print ] || { echo "launchctl $*" >> "${calls}"; exit \${NO_KICK:-0}; }
case $2 in */day.vindu.runner) ;; *) exit \${NOBODY:-0} ;; esac
set -- \${PIDS-${status === "enabled" ? 7 : "- 7"}}; for i in $(cat "${home}/looks" 2>/dev/null); do [ $# -lt 2 ] || shift; done; echo x >> "${home}/looks"
[ "\${1:--}" = - ] || printf '\\tpid = %s\\n' "$1"
printf '\\tlast exit code = %s\\n' "\${EXIT:-(never exited)}"`);
  script(join(home, "fakes/sleep"), "");
  return {
    home,
    app,
    command: join(home, ".local/bin/vindu"),
    install: (env: Record<string, string> = {}) => run([join(app, "Contents/Resources/after-install.sh")], { HOME: home, PATH: `${join(home, "fakes")}:${process.env.PATH}`, ...env }),
    calls: () => readFileSync(calls, "utf8").trim().split("\n"),
  };
}

describe("after-install.sh", () => {
  test("puts the command in place, turns the login agent on, and starts no pairing", async () => {
    const { install, calls, command, home } = installed("not found");
    expect((await install()).code).toBe(0);
    expect(calls()).toEqual(["vindu service on"]);
    expect(statSync(command).mode & 0o777).toBe(0o755);
    await run([command, "source", "on", "git", "--folder", "/a b"]);
    expect(calls().at(-1)).toBe("vindu source on git --folder /a b");
    expect(existsSync(join(home, "Library/LaunchAgents"))).toBe(false);
  });

  test("over an app that already runs, it starts the new program", async () => {
    const { install, calls } = installed("enabled");
    for (let i = 0; i < 2; i++) expect((await install()).code).toBe(0);
    const once = ["vindu service on", `launchctl kickstart -k gui/${process.getuid!()}/day.vindu.runner`];
    expect(calls()).toEqual([...once, ...once]);
  });

  // Seen on macOS 27: the login item was "not found", and the program of the old version ran on after the update
  test("an old program that still runs is replaced, also when macOS knows no login item of it", async () => {
    const { install, calls } = installed("not found");
    expect((await install({ PIDS: "7" })).code).toBe(0);
    expect(calls()).toEqual(["vindu service on", expect.stringContaining("launchctl kickstart -k")]);
  });

  test("a new program that macOS has started already is not started again", async () => {
    const { install, calls } = installed("enabled");
    expect((await install({ PIDS: "7 8" })).code).toBe(0);
    expect(calls()).toEqual(["vindu service on"]);
  });

  // With ditto, which only a Mac has.
  test.if(process.platform === "darwin")("puts the second app beside this one and replaces an older one, before the login items are turned on", async () => {
    const { install, app, home, calls } = installed("not found");
    const carried = join(app, "Contents/Helpers/VinduPersonal.app/Contents/MacOS");
    mkdirSync(carried, { recursive: true });
    writeFileSync(join(carried, "vindu-personal"), "new");
    const second = join(home, "My Apps/VinduPersonal.app");
    mkdirSync(join(second, "Contents/MacOS"), { recursive: true });
    writeFileSync(join(second, "Contents/MacOS/of-an-older-version"), "");
    script(join(app, "Contents/MacOS/vindu"), `[ "$*" != "service on" ] || cat "${second}/Contents/MacOS/vindu-personal" >> "${join(home, "calls")}"`);
    expect((await install()).code).toBe(0);
    expect(calls()).toEqual(["new"]);
    expect(readdirSync(join(second, "Contents/MacOS"))).toEqual(["vindu-personal"]);
  });

  test("over a version that had a second app, a version without one turns it off and removes it", async () => {
    const { install, home, calls } = installed("not found");
    const second = join(home, "My Apps/VinduPersonal.app");
    mkdirSync(join(second, "Contents/MacOS"), { recursive: true });
    script(join(second, "Contents/MacOS/login-item"), `echo "login-item $*" >> "${join(home, "calls")}"`);
    expect((await install()).code).toBe(0);
    expect(calls()).toEqual(["login-item off", "vindu service on"]);
    expect(existsSync(second)).toBe(false);
  });

  test("replaces a link at the place of the command, not the file it points to", async () => {
    const { install, command, home } = installed("not found");
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(join(home, "precious"), "stays");
    symlinkSync(join(home, "precious"), command);
    expect((await install()).code).toBe(0);
    expect(readFileSync(join(home, "precious"), "utf8")).toBe("stays");
    expect(readFileSync(command, "utf8")).toContain("exec ");
  });

  test("prints the line for the PATH only when ~/.local/bin is not on it", async () => {
    const { install, home } = installed("not found");
    const { out } = await install({ SHELL: "/bin/zsh" });
    expect(out).toContain('    export PATH="$HOME/.local/bin:$PATH"\n');
    expect(out).toContain("~/.zshrc");
    expect((await install({ SHELL: "/bin/bash" })).out).toContain("~/.bash_profile");
    expect((await install({ PATH: `${home}/fakes:${process.env.PATH}:${home}/.local/bin` })).out).toBe("");
  });

  test("fails when macOS refuses the login item", async () => {
    expect((await installed("not found").install({ REFUSED: "1" })).code).toBe(1);
  });

  test("a program that macOS cannot start asks for a restart, also after an update", async () => {
    for (const status of ["not found", "enabled"]) {
      const { code, out } = await installed(status).install({ PIDS: "", EXIT: "78: EX_CONFIG", NO_KICK: "1" });
      expect([code, out]).toEqual([78, expect.stringContaining("Restart this Mac")]);
    }
  });

  test("a login item that the person has turned off is named, with the place to allow it", async () => {
    // As the real program does: it says where to allow it, and fails
    const { code, out } = await installed("requires approval").install({ PIDS: "", REFUSED: "1" });
    expect([code, out]).toEqual([78, expect.stringContaining("refused, and why")]);
  });

  test("a program that ends again and again is a failure, one that needs some seconds is not", async () => {
    const many = Array.from({ length: 30 }, (_, i) => i + 1).join(" ");
    expect((await installed("not found").install({ PIDS: many, EXIT: "1" })).code).toBe(1);
    expect((await installed("not found").install({ PIDS: "1 2 3 4 5 6", EXIT: "78: EX_CONFIG" })).code).toBe(0);
  });

  test("an old program that macOS does not end is a failure", async () => {
    expect((await installed("enabled").install({ NO_KICK: "1" })).code).not.toBe(0);
  });

  // Seen on macOS 27.0: started again after an update, the program was looked for in the app of the older version
  test("when macOS cannot find the program, the login item is added anew before a restart is asked for", async () => {
    const { install, calls } = installed("enabled");
    // One look before, one after "service on", ten while it does not run, and then it does
    const { code, out } = await install({ PIDS: `7 7 ${"- ".repeat(10)}8`, EXIT: "78" });
    expect([code, out]).toEqual([0, expect.not.stringContaining("Restart this Mac")]);
    expect(calls()).toEqual(["vindu service on", expect.stringContaining("kickstart -k"), "vindu service off", "vindu service on"]);
    const never = await installed("enabled").install({ PIDS: "7 7 -", EXIT: "78" });
    expect([never.code, never.out]).toEqual([78, expect.stringContaining("Restart this Mac")]);
  });

  test("it does not wait for the program when nobody is signed in at the screen", async () => {
    expect((await installed("not found").install({ NOBODY: "1", PIDS: "" })).code).toBe(0);
  });
});

onMac("the release", () => {
  const NAMES = { VINDU_SIGN_IDENTITY: "Made Up: O'Neil (TEST)", VINDU_SIGN_HOST: "signer.invalid", VINDU_NOTARY_KEY: "/made/up.p8", VINDU_NOTARY_KEY_ID: "KEYID", VINDU_NOTARY_ISSUER: "ISSUER" };

  /** build.sh with stand-ins first on the PATH. "ssh" runs its command here, and codesign signs ad hoc instead of with the identity. */
  function release(env: Record<string, string> = {}) {
    const home = newHome();
    const fakes = join(home, "fakes");
    const calls = join(home, "calls");
    mkdirSync(fakes);
    const copy = copySources(home);
    const log = (name: string) => `echo "${name} $*" >> "${calls}"`;
    script(join(fakes, "bun"), `${log("bun")}\nexec "${process.execPath}" "$@"`);
    script(join(fakes, "ssh"), `while [[ $1 == -* ]]; do shift 2; done\n${log("ssh")}\nshift; exec bash -c "$*"`);
    script(join(fakes, "scp"), `args=(); for a in "$@"; do case $a in -q | -o | BatchMode=yes) ;; *) args+=("\${a#signer.invalid:}") ;; esac; done\ncp "\${args[@]}"`);
    script(join(fakes, "launchctl"), `if [ "$1" = bootstrap ]; then bash "$(plutil -extract ProgramArguments.1 raw "$3")"; fi`);
    script(join(fakes, "codesign"), `${log("codesign")}\nargs=(); while [ $# -gt 0 ]; do case $1 in -s) args+=(-s -); shift ;; --timestamp) ;; app.entitlements) args+=("\${OTHER_ENTITLEMENTS:-$1}") ;; *) args+=("$1") ;; esac; shift; done\nexec /usr/bin/codesign "\${args[@]}"`);
    script(join(fakes, "spctl"), log("spctl"));
    script(join(fakes, "xcrun"), `${log("xcrun")}\ncase "$1 $2" in\n"notarytool submit") echo "{\\"id\\":\\"the-id\\",\\"status\\":\\"\${APPLE:-Accepted}\\"}" ;;\n"notarytool log") echo "the reason" ;;\nesac`);
    return {
      home,
      zip: join(copy, "dist/vindu-darwin-arm64.zip"),
      build: (...args: string[]) => run(["bash", join(copy, "macos/build.sh"), ...args], { HOME: home, PATH: `${fakes}:${process.env.PATH}`, ...env }),
      calls: () => (existsSync(calls) ? readFileSync(calls, "utf8") : ""),
    };
  }

  /** The folder with what is in the zip. unzip, unlike ditto, leaves a file "._name" for each extended attribute, which breaks the signature. */
  async function unpacked(zip: string): Promise<string> {
    const folder = newHome();
    for (const [into, command] of [["ditto", ["ditto", "-x", "-k", zip]], ["unzip", ["unzip", "-q", zip, "-d"]]] as const) {
      expect(await run([...command, join(folder, into)])).toEqual({ code: 0, out: "" });
      expect(readdirSync(join(folder, into))).toEqual(["VinduRunner.app"]);
      expect(await run(["codesign", "--verify", "--strict", "--deep", join(folder, into, "VinduRunner.app")])).toEqual({ code: 0, out: "" });
    }
    return join(folder, "ditto");
  }

  test("a missing name stops it before it builds, and it says which one", async () => {
    const { VINDU_NOTARY_KEY_ID: _, ...rest } = NAMES;
    const one = release(rest);
    const { code, out } = await one.build();
    expect(code).toBe(1);
    expect([...out.matchAll(/VINDU_\w+/g)].flat()).toEqual(["VINDU_NOTARY_KEY_ID"]);
    expect(one.calls()).toBe("");

    const none = release();
    expect([...(await none.build()).out.matchAll(/VINDU_\w+/g)].flat()).toEqual(Object.keys(NAMES));
    expect(none.calls()).toBe("");
  });

  test("signs on the other Mac, sends the app to Apple, staples and checks it, then packs it", async () => {
    // One name from the file, which the environment wins over.
    const { VINDU_NOTARY_KEY_ID: id, ...rest } = NAMES;
    const { build, calls, home, zip } = release(rest);
    mkdirSync(join(home, ".config/vindu"), { recursive: true });
    writeFileSync(join(home, ".config/vindu/signing.env"), `VINDU_NOTARY_KEY_ID=${id}\nVINDU_NOTARY_ISSUER=not-this-one\n`);
    const { code, out } = await build();
    expect([code, out]).toEqual([0, expect.any(String)]);
    for (const value of [NAMES.VINDU_NOTARY_KEY, id, NAMES.VINDU_NOTARY_ISSUER]) expect(out).not.toContain(value);

    const order = ["bun build", "ssh signer.invalid", `codesign -f -s ${NAMES.VINDU_SIGN_IDENTITY} --options runtime --timestamp --entitlements app.entitlements VinduRunner.app`, "xcrun notarytool submit", "xcrun stapler staple", "codesign --verify --strict", "spctl --assess --type execute"];
    const at = order.map((step) => calls().indexOf(step));
    expect([at, Math.min(...at)]).toEqual([at.toSorted((a, b) => a - b), expect.any(Number)]);
    expect(Math.min(...at)).toBeGreaterThanOrEqual(0);
    expect(calls()).toContain(`--key ${NAMES.VINDU_NOTARY_KEY} --key-id ${id} --issuer ${NAMES.VINDU_NOTARY_ISSUER} --wait`);

    const folder = await unpacked(zip);
    if (!MAC_SOURCES_SHIPPED.length) return;
    // Another program can change its settings, but not where it sends.
    expect(readFileSync(join(folder, "VinduRunner.app", PERSONAL, "Contents/MacOS/vindu-personal"), "latin1").match(ADDRESS)).toEqual(["https://www.vindu.day"]);
    // The same identity for both, the inner one first and without the entitlement.
    const signed = calls().split("\n").filter((line) => line.startsWith("codesign -f"));
    const by = `codesign -f -s ${NAMES.VINDU_SIGN_IDENTITY} --options runtime --timestamp`;
    expect(signed).toEqual([`${by} -i day.vindu.personal.login-item VinduRunner.app/${PERSONAL}/Contents/MacOS/login-item`, `${by} VinduRunner.app/${PERSONAL}`, `${by} --entitlements app.entitlements VinduRunner.app`]);
  });

  test("with --test it signs with the same identity, sends nothing to Apple, and leaves no file with the release name in dist", async () => {
    const { VINDU_SIGN_IDENTITY, VINDU_SIGN_HOST } = NAMES;
    const folder = newHome();
    const without = release({ VINDU_SIGN_IDENTITY });
    expect([...(await without.build("--test", folder)).out.matchAll(/VINDU_\w+/g)].flat()).toEqual(["VINDU_SIGN_HOST"]);

    const { build, calls, zip } = release({ VINDU_SIGN_IDENTITY, VINDU_SIGN_HOST });
    expect(await build("--test", folder)).toEqual({ code: 0, out: expect.any(String) });
    expect(calls()).toContain(`codesign -f -s ${VINDU_SIGN_IDENTITY} --options`);
    expect(calls()).not.toContain("xcrun");
    expect([existsSync(zip), readdirSync(folder)]).toEqual([false, ["vindu-darwin-arm64.zip"]]);
    const app = await unpacked(join(folder, "vindu-darwin-arm64.zip"));
    if (!MAC_SOURCES_SHIPPED.length) return;
    expect(readFileSync(join(app, "VinduRunner.app", PERSONAL, "Contents/MacOS/vindu-personal"), "latin1").match(ADDRESS)).toEqual(["http://127.0.0.1:8787"]);
  });

  test("reads the names from the file as they are written, and prints none of the values", async () => {
    // Without quotes a shell would stop at the first bracket.
    const id = `Developer ID Application: Made Up Co (${"TEST" + "123456"})`; // in parts, or export-public.sh stops here
    const lines = [`VINDU_SIGN_IDENTITY=${id}`, "VINDU_SIGN_HOST='signer.invalid'", 'VINDU_NOTARY_KEY="/made up/key.p8"', "VINDU_NOTARY_KEY_ID=$(touch ran)", "VINDU_NOTARY_ISSUER=ISSUER"];
    const { build, calls, home } = release();
    mkdirSync(join(home, ".config/vindu"), { recursive: true });
    writeFileSync(join(home, ".config/vindu/signing.env"), `# made up\n${lines.join("\n")}`);
    const { code, out } = await build();
    expect([code, out]).toEqual([0, expect.any(String)]);
    for (const value of ["TEST123456", "made up", "touch ran"]) expect(out).not.toContain(value);
    expect(calls()).toContain(`codesign -f -s ${id} --options`);
    expect(calls()).toContain("--key /made up/key.p8 --key-id $(touch ran) --issuer ISSUER --wait");
  });

  test("when Apple refuses, it prints the reasons, fails and leaves no file with the release name", async () => {
    const { build, calls, zip } = release({ ...NAMES, APPLE: "Invalid" });
    mkdirSync(dirname(zip));
    writeFileSync(zip, "from an earlier build");
    const { code, out } = await build();
    expect([code, out]).toEqual([1, expect.stringContaining("the reason")]);
    expect(calls()).toContain("xcrun notarytool log the-id");
    expect(calls()).not.toContain("stapler");
    expect(existsSync(zip)).toBe(false);
  });

  test("an app that came back with another entitlement goes no further", async () => {
    const other = join(newHome(), "other.plist");
    writeFileSync(other, '<?xml version="1.0"?><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/><key>com.apple.security.cs.disable-library-validation</key><true/></dict></plist>');
    const { build, calls, zip } = release({ ...NAMES, OTHER_ENTITLEMENTS: other });
    const { code, out } = await build();
    expect([code, out]).toEqual([1, expect.stringContaining("entitlement")]);
    expect(calls()).not.toContain("notarytool");
    expect(existsSync(zip)).toBe(false);
  });
});

onMac("the machine test", () => {
  /** The part of run.sh that looks for questions, with "log" as given. The machine's login shell is zsh, as on every Mac. */
  async function look(log: string) {
    const root = newHome();
    mkdirSync(join(root, "work"));
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "work/tart.log"), "vnc://:made-up@127.0.0.1:5900\n");
    script(join(root, "log"), log);
    script(join(root, "uvx"), 'for picture; do :; done; echo "a picture" > "$picture"');
    const [, part] = readFileSync(join(RUNNER, "test/macos/run.sh"), "utf8").match(/\n(say "Looking for questions[^]*?)\nsay "Uninstalling"/)!;
    script(join(root, "part"), `set -euo pipefail\ncd ${root}; root=$PWD work=$PWD/work PATH=$PWD:$PATH
say() { :; }
fail() { echo "FAILED: $*" >&2; exit 1; }
admin() { case $1 in "/usr/bin/log show "*) ;; *) fail "not for this Mac: $1" ;; esac; zsh -c "\${1//\\/usr\\/bin\\/log/$root/log}"; }
${part}`);
    return { ...(await run([join(root, "part")])), picture: existsSync(join(root, "dist/macos-test.png")) };
  }
  const header = 'echo "Timestamp               Ty Process[PID:TID]"';
  const question = (app: string) => `echo "2026-12-23 09:00:00.000 Df tccd[1:2] AUTHREQ_PROMPTING: service=kTCCServiceSystemPolicyDesktopFolder, subject=Sub:{${app}}"`;

  test("fails on a question of macOS about the app, and keeps the picture of it", async () => {
    const { code, out, picture } = await look(`${header}\n${question("day.vindu.runner")}`);
    expect([code, out, picture]).toEqual([1, expect.stringContaining("kTCCServiceSystemPolicyDesktopFolder"), true]);
  });

  test("passes without one, also when another program asked", async () => {
    expect(await look(`${header}\n${question("com.example.other")}`)).toEqual({ code: 0, out: "", picture: true });
  });

  test("fails when the log cannot be read", async () => {
    expect(await look('echo "log: Could not open local log store" >&2; exit 1')).toMatchObject({ code: 1, out: expect.stringContaining("log"), picture: true });
    expect((await look("exit 0")).code).toBe(1);
  });
});
