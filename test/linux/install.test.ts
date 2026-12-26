// install.sh with made-up release files and system programs. The real ones: run.sh in this folder.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { FakeServer } from "../../scripts/fake-server";
import { LOCK_NOW, lockHeld, newHome } from "../core/helpers";

setDefaultTimeout(30_000);

const SCRIPT = readFileSync(join(import.meta.dir, "../../install.sh"), "utf8");
const RELEASES = "https://releases.example.com/runner";
const withAddress = (address: string) => SCRIPT.replace(/releases='[^']*'/, `releases='${address}'`);
const RELEASED = withAddress(RELEASES);

/** The runner, as far as the installer sees it. */
const PROGRAM = `#!/bin/sh
echo "vindu $*" >> "$LOG"
case "$1" in
  --version) [ -z "$BROKEN" ] || exit 1; echo 9.9.9 ;;
  service) ${LOCK_NOW} >> "$LOG.lock"; mkdir -p "$HOME/.config/systemd/user"; echo unit > "$HOME/.config/systemd/user/vindu.service"; [ -z "$NO_START" ] ;;
  source) case "$4" in */gone) exit 1 ;; esac ;;
  status) [ -e "$HOME/.vindu/tokens.json" ] && echo "Machine:       studio, on the board of a@example.com" || echo "This machine is not connected to a board. Type \`vindu pair\`." ;;
  pair) ${LOCK_NOW} >> "$LOG.lock"; echo "CODE-1234"; [ -z "$NO_PAIR" ] ;;
esac
`;

function setup(system = "Linux", processor = "aarch64") {
  const root = newHome();
  const [home, bin, release, apps] = ["home", "bin", "release", "apps"].map((name) => (mkdirSync(join(root, name)), join(root, name)));
  const log = join(root, "log");
  const put = (file: string, text: string) => (mkdirSync(dirname(file), { recursive: true }), writeFileSync(file, text), chmodSync(file, 0o755));
  const fake = (name: string, text: string) => put(join(bin, name), `#!/bin/sh\n${text}\n`);

  fake("uname", `[ "$1" = -m ] && echo ${processor} || echo ${system}`);
  fake("sysctl", `echo ${processor === "arm64" ? 1 : 0}`);
  fake("systemctl", `[ "$2" != show ] || { echo 7; exit; }; echo "systemctl $*" >> "$LOG"; [ -z "$NO_SYSTEMD" ]`);
  fake("sleep", `case $1 in 0*) exec /bin/sleep "$1" ;; esac`); // not the seconds that the installer waits
  fake("loginctl", `echo "loginctl $*" >> "$LOG"\ncase "$1" in show-user) echo "\${LINGER:-no}" ;; *) [ -z "$NO_LINGER" ] ;; esac`);
  // The real one on Linux. A Mac has none, and there the installer asks perl when it knows that it is on a Mac.
  if (!existsSync("/usr/bin/flock")) fake("flock", `exec perl -e '$SIG{ALRM} = sub { exit $ARGV[3] }; alarm $ARGV[1]; open L, "<&=$ARGV[4]"; flock L, 2 or die' -- "$@"`);
  fake("sudo", `echo "sudo $*" >> "$LOG"`);
  fake("curl", `for last; do :; done; echo "curl $last" >> "$LOG"; echo "$*" >> "${root}/curl-options"\nwhile [ "$1" != -o ]; do shift; done; cp "${release}/\${last##*/}" "$2"`);
  // A zip file here is a text, and unpacking it makes the app.
  fake("ditto", `[ "$(cat "$3")" = "the app" ] || exit 1; mkdir -p "$4/VinduRunner.app/Contents/Resources"; cp "${root}/after" "$4/VinduRunner.app/Contents/Resources/after-install.sh"`);
  put(join(root, "after"), `echo "after-install $0" >> "$LOG"; ${LOCK_NOW} >> "$LOG.lock"\nmkdir -p "$HOME/.local/bin"; cp "${root}/program" "$HOME/.local/bin/vindu"\n`);
  put(join(root, "program"), PROGRAM);

  const files: Record<string, string> = { "vindu-linux-arm64": PROGRAM, "vindu-linux-x64": `${PROGRAM}# x64\n`, "vindu-darwin-arm64.zip": "the app" };
  for (const [name, text] of Object.entries(files)) put(join(release, name), text);
  const sum = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
  writeFileSync(join(release, "SHA256SUMS"), Object.entries(files).map(([name, text]) => `${sum(text)}  ${name}\n`).join(""));

  const program = join(home, ".local/bin/vindu");
  return {
    root, home, release, apps, program, put,
    unit: join(home, ".config/systemd/user/vindu.service"),
    /** If somebody had the lock, once while the new program is set up and once at the pairing */
    locks: () => readFileSync(`${log}.lock`, "utf8"),
    log: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
    /** The checksum is of the file that the installer copies, so the real runner is behind it. */
    useRealRunner() {
      const text = `#!/bin/sh\n[ "$1" = service ] || exec '${process.execPath}' '${join(import.meta.dir, "../../src/cli.ts")}' "$@"\n`;
      put(join(release, "vindu-linux-arm64"), text);
      writeFileSync(join(release, "SHA256SUMS"), `${sum(text)}  vindu-linux-arm64\n`);
    },
    /** Through a pipe, as in "curl ... | sh". */
    async install(args: string[] = ["--from", release, "--apps", apps], env: Record<string, string> = {}, script = SCRIPT) {
      const child = Bun.spawn(["sh", "-s", "--", ...args], {
        cwd: root, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, LOG: log, TMPDIR: root, ...env }, stdin: new Blob([script]), stdout: "pipe", stderr: "pipe",
      });
      const [out, err] = await Promise.all([child.stdout.text(), child.stderr.text()]);
      return { code: await child.exited, out: out + err };
    },
    /**
     * The same pipe in a terminal, where somebody types these answers, each when the question is there once more.
     * `early` is typed before the installer starts, and `to` is a file that takes its output.
     */
    async inTerminal(answers: string[], env: Record<string, string> = {}, args = ["--from", release, "--apps", apps], { early = "", to = "" } = {}) {
      writeFileSync(join(root, "install.sh"), SCRIPT);
      const wait = early && "echo ready; until [ -e typed ]; do sleep 0.1; done\n";
      writeFileSync(join(root, "piped.sh"), `${wait}cat install.sh | sh -s -- ${args.map((arg) => `'${arg}'`).join(" ")}${to && ` >${to}`}\n`);
      let out = "";
      const terminal = new Bun.Terminal({ cols: 300, rows: 24, data: (_, data) => void (out += new TextDecoder().decode(data)) });
      // Bun's terminal alone is not the one behind /dev/tty. That of "script" is.
      const command = process.platform === "darwin" ? ["script", "-q", "/dev/null", "sh", "piped.sh"] : ["script", "-qec", "sh piped.sh", "/dev/null"];
      const child = Bun.spawn(command, { cwd: root, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, LOG: log, TMPDIR: root, ...env }, terminal });
      const limit = setTimeout(() => child.kill(), 20_000);
      const gone = () => child.exitCode !== null || child.signalCode;
      if (early) {
        while (!out.includes("ready\r\n") && !gone()) await Bun.sleep(20);
        terminal.write(early);
        while (out.endsWith("ready\r\n") && !gone()) await Bun.sleep(20); // the terminal shows what it has taken
        writeFileSync(join(root, "typed"), "");
      }
      for (const [n, answer] of answers.entries()) {
        while (out.split(/skip: /).length < n + 2 && !gone()) await Bun.sleep(20);
        terminal.write(answer);
      }
      const code = await child.exited;
      clearTimeout(limit);
      terminal.close();
      return { code, out: out.replaceAll("\r\n", "\n") };
    },
    /** Nothing in the home folder or the applications, and no temporary folder left. */
    untouched: () => {
      expect(readdirSync(home)).toEqual([]);
      expect(readdirSync(apps)).toEqual([]);
      expect(readdirSync(root).sort()).toEqual(["after", "apps", "bin", "home", "log", "program", "release"].filter((name) => existsSync(join(root, name))));
    },
  };
}

test("no part of the script does anything before the last character is there", async () => {
  const { install, log, untouched } = setup();
  const end = SCRIPT.trimEnd().length;
  const cuts = [...Array(20).keys()].map((n) => Math.floor((n * end) / 20)).concat([...Array(20).keys()].map((n) => end - 1 - n));
  for (const cut of cuts) await install(undefined, {}, SCRIPT.slice(0, cut));
  expect(log()).toEqual([]);
  untouched();
});

describe("the download", () => {
  test("comes from the release address, and a wrong system changes nothing", async () => {
    for (const [system, processor, file] of [["Linux", "x86_64", "vindu-linux-x64"], ["Linux", "aarch64", "vindu-linux-arm64"], ["Darwin", "arm64", "vindu-darwin-arm64.zip"]]) {
      const { install, log, apps } = setup(system, processor);
      expect((await install(["--apps", apps], {}, RELEASED)).code).toBe(0);
      expect(log().filter((line) => line.startsWith("curl"))).toEqual([file, "SHA256SUMS"].map((name) => `curl ${RELEASES}/latest/download/${name}`));
    }
    for (const [system, processor] of [["Linux", "armv7l"], ["Linux", "riscv64"], ["Darwin", "x86_64"], ["FreeBSD", "amd64"]]) {
      const { install, untouched } = setup(system, processor);
      const { code, out } = await install();
      expect(code).toBe(1);
      expect(out).toContain("Linux (x64 or arm64) and on Macs with Apple silicon");
      untouched();
    }
  });

  test("one that stands still is given up and tried again", async () => {
    const { install, root } = setup();
    await install([], {}, RELEASED);
    const calls = readFileSync(join(root, "curl-options"), "utf8").trim().split("\n");
    expect(calls).toHaveLength(2);
    for (const call of calls) for (const option of ["--retry", "--connect-timeout", "--speed-limit", "--speed-time"]) expect(call).toMatch(new RegExp(`${option} [1-9]`));
  });

  test("the placeholder stops it, and so does an address without https", async () => {
    // The placeholder is put together here, because the public copy has the address in its place.
    for (const script of [withAddress("@VINDU_RELEASES" + "@"), withAddress(RELEASES.replace("https://", "http://"))]) {
      const { install, log, untouched } = setup();
      const { code, out } = await install([], {}, script);
      expect(code).toBe(1);
      expect(out).toContain("no release address");
      expect(log().join()).not.toContain("curl");
      untouched();
    }
  });

  test("a wrong checksum stops it before anything is installed", async () => {
    for (const system of ["Linux", "Darwin"]) {
      const { install, release, log, untouched, put } = setup(system, "arm64");
      const file = join(release, system === "Linux" ? "vindu-linux-arm64" : "vindu-darwin-arm64.zip");
      put(file, readFileSync(file, "utf8").replace(/.$/s, "!")); // one byte
      const { code, out } = await install();
      expect(code).toBe(1);
      expect(out).toContain("checksum");
      expect(log().join()).not.toContain("vindu ");
      untouched();
    }
  });

  test("a missing or doubled checksum line and a missing file stop it", async () => {
    const line = (release: string) => readFileSync(join(release, "SHA256SUMS"), "utf8").split("\n")[0];
    for (const text of [() => "", (release: string) => `${line(release)}\n${line(release)}\n`]) {
      const { install, release, untouched } = setup();
      writeFileSync(join(release, "SHA256SUMS"), text(release));
      expect((await install()).out).toContain("checksum");
      untouched();
    }
    const { install, root, untouched } = setup();
    expect((await install(["--from", join(root, "apps")])).code).toBe(1);
    untouched();
  });

  test("an unknown option or one without its value stops it", async () => {
    const { install, untouched } = setup();
    for (const args of [["--form", "x"], ["--from"], ["now"]]) expect((await install(args)).code).toBe(1);
    untouched();
  });
});

describe("while vindu uninstall works, and the other way round", () => {
  for (const system of ["Linux", "Darwin"]) {
    test(`it has the lock until the program is set up, not while it pairs, and leaves no file for it: ${system}`, async () => {
      const { install, locks, home } = setup(system, "arm64");
      expect((await install()).code).toBe(0);
      expect(locks()).toBe("locked\nfree\n");
      expect(readdirSync(home).filter((name) => ![".local", ".config"].includes(name))).toEqual([]);
    });

    test(`it waits some seconds, then it stops and changes nothing, and a crash of the other one frees the lock: ${system}`, async () => {
      const { install, log, home, untouched, program, put } = setup(system, "arm64");
      const { release } = await lockHeld(home);
      const start = Date.now();
      const { code, out } = await install();
      expect([code, out]).toEqual([1, expect.stringContaining("Nothing was changed")]);
      expect(out).toContain("being removed");
      expect(Date.now() - start).toBeLessThan(15_000);
      expect(log().filter((line) => !line.includes("show-environment"))).toEqual([]);
      untouched();

      // What the one that has the lock is about to put in place
      put(`${program}.new`, "of another installer");
      expect((await install()).code).toBe(1);
      expect(readFileSync(`${program}.new`, "utf8")).toBe("of another installer");
      await release();
      expect((await install()).code).toBe(0);
    });

    test(`it goes on when the other one ends in time: ${system}`, async () => {
      const { install, home } = setup(system, "arm64");
      const { release } = await lockHeld(home);
      const installed = install();
      await Bun.sleep(1500);
      expect(existsSync(join(home, ".local"))).toBe(false);
      await release();
      expect((await installed).code).toBe(0);
    });
  }
});

describe("Linux", () => {
  test("installs, starts, turns lingering on and pairs, without sudo", async () => {
    const { install, log, program } = setup();
    const { code, out } = await install();
    expect(code).toBe(0);
    expect(readFileSync(program, "utf8")).toBe(PROGRAM);
    expect(log().filter((line) => !line.includes("show-environment"))).toEqual(["vindu --version", "vindu service on", `loginctl show-user ${userInfo().username} -p Linger --value`, "loginctl --no-ask-password enable-linger", "vindu --version", "vindu status", "vindu pair"]);
    expect(out.indexOf("~/.local/bin/vindu pair")).toBeLessThan(out.indexOf("CODE-1234"));
    expect(out).toContain('export PATH="$HOME/.local/bin:$PATH"');
    expect(out).not.toContain("sudo");
  });

  test("says nothing about the PATH when the folder is on it", async () => {
    const { install, home, root } = setup();
    expect((await install(undefined, { PATH: `${root}/bin:/usr/bin:/bin:${home}/.local/bin` })).out).not.toContain("PATH");
  });

  test("the server's address goes to vindu pair unchanged", async () => {
    const { install, log, release } = setup();
    await install(["--server", "http://127.0.0.1:1/a b", "--from", release]);
    expect(log().at(-1)).toBe("vindu pair --server http://127.0.0.1:1/a b");
  });

  test("a second run renews the program, starts it again and keeps the pairing", async () => {
    const { install, log, home, program, put } = setup();
    put(program, "old");
    put(join(home, ".vindu/tokens.json"), "tokens");
    put(join(home, ".vindu/secrets.json"), "secrets");
    const { code, out } = await install();
    expect(code).toBe(0);
    expect(out).not.toContain("CODE-1234");
    expect(readFileSync(program, "utf8")).toBe(PROGRAM);
    expect(log()).toContain("systemctl --user restart vindu.service");
    expect(log().join()).not.toContain("vindu pair");
    expect(out).toContain("To connect it to another vindu account: ~/.local/bin/vindu pair");
    expect(readFileSync(join(home, ".vindu/tokens.json"), "utf8")).toBe("tokens");
    expect(readFileSync(join(home, ".vindu/secrets.json"), "utf8")).toBe("secrets");
  });

  test("a failed pairing keeps the runner and says how to try again", async () => {
    const { install, program, unit, release } = setup();
    const { code, out } = await install(["--from", release, "--server", "http://localhost:3000"], { NO_PAIR: "1" });
    expect(code).not.toBe(0);
    expect(out).toContain("To try again: ~/.local/bin/vindu pair --server http://localhost:3000");
    expect(existsSync(program) && existsSync(unit)).toBe(true);
  });

  test("without the right to turn lingering on it prints the one command and goes on", async () => {
    const { install, log } = setup();
    const { code, out } = await install(undefined, { NO_LINGER: "1" });
    expect(code).toBe(0);
    expect(out).toContain(`sudo loginctl enable-linger ${userInfo().username}`);
    expect(out).toContain("stops when you sign out");
    expect(log().join("\n")).not.toContain("sudo");
  });

  test("asks for no administrator when lingering is on already, also where turning it on is refused", async () => {
    const { install, log } = setup();
    const { code, out } = await install(undefined, { LINGER: "yes", NO_LINGER: "1" });
    expect(code).toBe(0);
    expect(out).not.toContain("sudo");
    expect(log().join()).not.toContain("enable-linger");
  });

  test("without a systemd user session it installs nothing", async () => {
    const { install, untouched } = setup();
    const { code, out } = await install(undefined, { NO_SYSTEMD: "1" });
    expect(code).toBe(1);
    expect(out).toContain("not supported yet");
    untouched();
  });

  test("when the service does not start, a new installation is taken back and an old one runs again", async () => {
    const first = setup();
    const { code, out } = await first.install(undefined, { NO_START: "1" });
    expect(code).toBe(1);
    expect(out).toContain("removed again");
    expect(existsSync(first.program) || existsSync(first.unit)).toBe(false);
    expect(first.log().join()).not.toContain("vindu pair");

    const OLD = `#!/bin/sh\necho "old $*" >> "$LOG"\n`;
    for (const breaks of ["service", "restart", "crash"]) {
      const second = setup();
      second.put(second.program, OLD);
      if (breaks === "restart") second.put(join(second.root, "bin/systemctl"), `#!/bin/sh\n[ "$2" != show ] || { echo 7; exit; }\necho "systemctl $*" >> "$LOG"\n[ "$2" != restart ] || ! grep -q 9.9.9 "${second.program}"\n`);
      // systemd is content with the restart, and the program ends a moment later, again and again: a new process each time
      if (breaks === "crash") second.put(join(second.root, "bin/systemctl"), `#!/bin/sh\n[ "$2" != show ] || { grep -q 9.9.9 "${second.program}" && echo $$ || echo 7; exit; }\necho "systemctl $*" >> "$LOG"\n`);
      const { code, out } = await second.install(undefined, breaks === "service" ? { NO_START: "1" } : {});
      expect([code, readFileSync(second.program, "utf8")]).toEqual([1, OLD]);
      expect(out).toContain("the old one is back and runs");
      expect(second.log().slice(-2)).toEqual(["old service on", "systemctl --user restart vindu.service"]);
      expect(readdirSync(dirname(second.program))).toEqual(["vindu"]);
    }
  });

  test("a program that does not run here replaces nothing", async () => {
    const { install, program, put } = setup();
    put(program, "old");
    const { code, out } = await install(undefined, { BROKEN: "1" });
    expect(code).toBe(1);
    expect(out).toContain("does not run on this system");
    expect(readFileSync(program, "utf8")).toBe("old");
    expect(readdirSync(dirname(program))).toEqual(["vindu"]);
  });
});

describe("the folder with the code", () => {
  const LATER = "~/.local/bin/vindu source on git --folder <path>";
  /** What the installer gave to the runner, without what it does in every run. */
  const given = (log: string[]) => log.filter((line) => line.startsWith("vindu source"));

  test("Enter takes the first usual folder that is there, before the code is shown", async () => {
    for (const system of ["Linux", "Darwin"]) {
      const { inTerminal, home, log } = setup(system, "arm64");
      for (const name of ["projects", "code"]) mkdirSync(join(home, name));
      const { code, out } = await inTerminal(["\r"]);
      expect(code).toBe(0);
      expect(out).toContain("[~/code]");
      expect(given(log())).toEqual([`vindu source on git --folder=${home}/code`]);
      expect(log().at(-1)).toBe("vindu pair");
      expect(out).toContain(LATER); // how to change it
      expect(out).toContain("~/.local/bin/vindu source off git"); // and how to stop it
    }
  });

  test("a key pressed before the question is there is no answer to it", async () => {
    // During the download, and while the runner looks at a folder that it then refuses.
    for (const [early, answers] of [["\r", ["~/work\r"]], ["", ["~/gone\r\r", "~/work\r"]]] as const) {
      const { inTerminal, home, log } = setup();
      mkdirSync(join(home, "src"));
      expect((await inTerminal([...answers], {}, undefined, { early })).code).toBe(0);
      expect(given(log()).filter((line) => !line.endsWith("/gone"))).toEqual([`vindu source on git --folder=${home}/work`]);
    }
  });

  test("spaces and ~ work, also as a terminal writes a folder that is dropped on it", async () => {
    for (const [typed, folder] of [["~/My code", "/My code"], ["~/My\\ code/", "/My code/"], ["  ~  ", ""]]) {
      const { inTerminal, home, log } = setup();
      expect((await inTerminal([`${typed}\r`])).code).toBe(0);
      expect(given(log())).toEqual([`vindu source on git --folder=${home}${folder}`]);
    }
  });

  test("skip, the end of the input, and Enter without a usual folder leave it out", async () => {
    for (const [answer, folder] of [["skip\r", "src"], ["\x04", "src"], ["\r", "Pictures"]]) {
      const { inTerminal, home, log } = setup();
      mkdirSync(join(home, folder));
      const { code, out } = await inTerminal([answer]);
      expect(code).toBe(0);
      expect(given(log())).toEqual([]);
      expect(log().at(-1)).toBe("vindu pair");
      expect(out).toContain(LATER);
    }
  });

  test("Ctrl-C stops there, and nothing is chosen or connected", async () => {
    const { inTerminal, home, log } = setup();
    mkdirSync(join(home, "src"));
    expect((await inTerminal(["\x03"])).code).not.toBe(0);
    expect(log().at(-1)).toBe("vindu status");
  });

  test("without a terminal, in CI with one, and with the output in a file, it never asks and says in one line how to name it", async () => {
    const pipe = setup();
    const ci = setup();
    const file = setup();
    for (const { home } of [pipe, ci, file]) mkdirSync(join(home, "src"));
    const { code: exit } = await file.inTerminal([], {}, undefined, { to: "output" });
    const written = { code: exit, out: readFileSync(join(file.root, "output"), "utf8") };
    for (const [{ log }, { code, out }] of [[pipe, await pipe.install()], [ci, await ci.inTerminal([], { CI: "true" })], [file, written]] as const) {
      expect(code).toBe(0);
      expect(out).not.toContain("Where is your code?");
      expect(out.split("\n").filter((line) => line.includes(LATER))).toHaveLength(1);
      expect(given(log())).toEqual([]);
      expect(log().at(-1)).toBe("vindu pair");
    }
  });

  test("an earlier answer stays, and a machine that is connected is not asked", async () => {
    for (const [file, text] of [["config.json", '{"sources":{"git":{"on":false}}}'], ["tokens.json", "tokens"]]) {
      const { inTerminal, home, log, put } = setup();
      mkdirSync(join(home, "src"));
      put(join(home, ".vindu", file), text);
      const { code, out } = await inTerminal([]);
      expect(code).toBe(0);
      expect(out).not.toContain("Where is your code?");
      expect(given(log())).toEqual([]);
    }
  });

  test("a pairing that the real runner does not accept gets a new code, and one that it accepts stays", async () => {
    const device = { id: "device-1", name: "studio", email: "a@example.com" };
    const old = { "config.json": { server: "https://www.vindu.day", device, sources: { git: { on: false, onSeq: 1, content: false } } }, "tokens.json": { device: "device-1", main: "vdd_made_up" } };
    const cases: [string, object, boolean][] = [
      ["the same pairing", {}, true],
      ["tokens from before they named their machine", { "tokens.json": { main: "vdd_made_up" } }, false],
      ["a pairing that stopped between its two files", { "tokens.json": { device: "device-2", main: "vdd_made_up" } }, false],
      ["a machine that was removed on the board", { "run.json": { device: "device-1", removed: true, sources: {} } }, false],
      ["damaged settings", { "config.json": "not an object" }, false],
    ];
    for (const [name, changed, isConnected] of cases) {
      const server = new FakeServer();
      server.pairing.shift();
      const listener = server.listen();
      const { install, home, put, useRealRunner } = setup();
      useRealRunner();
      for (const [file, value] of Object.entries({ ...old, ...changed })) put(join(home, ".vindu", file), typeof value === "string" ? value : JSON.stringify(value));
      const { code, out } = await install(["--from", join(home, "../release"), "--server", listener.url.origin]);
      listener.stop(true);
      expect(out.includes("connected already"), name).toBe(isConnected);
      expect(out.includes("Connected as"), name).toBe(!isConnected && name !== "damaged settings");
      expect(code, name).toBe(name === "damaged settings" ? 1 : 0);
    }
  });

  test("the real runner checks the folder, the question comes again, and the path stays on this machine", async () => {
    const server = new FakeServer();
    server.pairing.shift(); // confirmed at the first question, to save time
    const listener = server.listen();
    const { inTerminal, home, release, useRealRunner } = setup();
    useRealRunner();
    for (const name of ["My code", "shut", "Documents"]) mkdirSync(join(home, name));
    writeFileSync(join(home, "file"), "");
    symlinkSync(join(home, "Documents"), join(home, "link"));
    chmodSync(join(home, "shut"), 0);
    const guarded = process.platform === "darwin" ? ["~/Documents\r", "~/link\r"] : [];
    const { code, out } = await inTerminal(["~/gone\r", "~/file\r", "~/shut\r", "--x\r", ...guarded, "~/My code\r"], {}, ["--from", release, "--server", listener.url.origin]);
    chmodSync(join(home, "shut"), 0o700);
    listener.stop(true);

    expect(code).toBe(0);
    expect(out).toContain(`There is no folder ${home}/gone.`);
    expect(out).toContain(`There is no folder ${home}/file.`);
    expect(out).toContain(`This user may not read ${home}/shut.`);
    expect(out.split("macOS would stop it there")).toHaveLength(guarded.length + 1);
    const { sources } = JSON.parse(readFileSync(join(home, ".vindu/config.json"), "utf8"));
    expect(sources.git).toMatchObject({ on: true, options: { folders: [join(home, "My code")] } });
    expect(out).toContain("Turned on: machine, ai_tools, git.");
    expect(server.requests.length).toBeGreaterThan(0);
    expect(JSON.stringify(server.requests)).not.toContain("My code");
  });
});

describe("macOS", () => {
  test("puts the app in place, runs its own script, then pairs", async () => {
    const { install, log, apps, put } = setup("Darwin", "arm64");
    put(join(apps, "VinduRunner.app/old-file"), "old");
    const { code, out } = await install();
    expect(code).toBe(0);
    expect(log()).toEqual([`after-install ${apps}/VinduRunner.app/Contents/Resources/after-install.sh`, "vindu --version", "vindu status", "vindu pair"]);
    expect(readdirSync(join(apps, "VinduRunner.app"))).toEqual(["Contents"]);
    expect(out).not.toContain("PATH"); // after-install.sh says it
  });

  test("a missing or failing after-install.sh is a plain error, and nothing is paired", async () => {
    const missing = setup("Darwin", "arm64");
    missing.put(join(missing.root, "bin/ditto"), `#!/bin/sh\nmkdir -p "$4/VinduRunner.app"\n`);
    const { code, out } = await missing.install();
    expect(code).toBe(1);
    expect(out).toContain("after-install.sh is missing");
    missing.untouched();

    const failing = setup("Darwin", "arm64");
    failing.put(join(failing.root, "after"), "exit 3\n");
    expect((await failing.install()).code).toBe(1);
    expect(failing.log()).toEqual([]);

    const update = setup("Darwin", "arm64");
    update.put(join(update.root, "after"), "exit 3\n");
    update.put(join(update.apps, "VinduRunner.app/Contents/Resources/after-install.sh"), 'echo "old after-install" >> "$LOG"\n');
    const failed = await update.install();
    expect(failed.code).toBe(1);
    expect(failed.out).toContain("the old one is back. To see if it runs");
    expect(update.log(), "the old app is there and set up again").toEqual(["old after-install"]);
  });

  // Until the new version runs, the old one is only in a folder that every end of the installer deletes
  test("Ctrl-C while the new version is set up does not lose the old one", async () => {
    const mac = setup("Darwin", "arm64");
    mac.put(join(mac.root, "after"), "kill -INT $PPID; kill -TERM $PPID; exit 3\n");
    mac.put(join(mac.apps, "VinduRunner.app/Contents/Resources/after-install.sh"), 'echo "old after-install" >> "$LOG"\n');
    expect(await mac.install()).toEqual({ code: 1, out: expect.stringContaining("the old one is back") });
    expect(mac.log()).toEqual(["old after-install"]);

    const linux = setup();
    linux.put(linux.program, "#!/bin/sh\n# the old one\n");
    linux.put(join(linux.root, "bin/systemctl"), `#!/bin/sh\n[ "$2" != show ] || { echo 7; exit; }\n[ "$2" != restart ] || ! grep -q 9.9.9 "${linux.program}" || { kill -INT $PPID; kill -TERM $PPID; exit 1; }\n`);
    expect(await linux.install()).toEqual({ code: 1, out: expect.stringContaining("the old one is back and runs") });
    expect(readFileSync(linux.program, "utf8")).toContain("the old one");
  });

  test("when macOS cannot start the program yet, the new app stays, nothing is paired, and it says how to go on", async () => {
    const { install, log, apps, put, root } = setup("Darwin", "arm64");
    put(join(apps, "VinduRunner.app/old-file"), "old");
    put(join(root, "after"), `${readFileSync(join(root, "after"), "utf8")}echo "Restart this Mac" >&2; exit 78\n`);
    const { code, out } = await install();
    expect(code).toBe(1);
    expect(out).toMatch(/Restart this Mac[^]*vindu 9\.9\.9 is installed, but it does not run yet[^]*\.local\/bin\/vindu pair/);
    expect(out).not.toContain("is installed.\n");
    expect(log()).toEqual([`after-install ${apps}/VinduRunner.app/Contents/Resources/after-install.sh`, "vindu --version"]);
    expect(readdirSync(join(apps, "VinduRunner.app"))).toEqual(["Contents"]);
  });

  test("with sudo it changes nothing, because the files would belong to root", async () => {
    const { install, root, put, log, untouched } = setup("Darwin", "arm64");
    put(join(root, "bin/id"), "#!/bin/sh\necho 0\n");
    const { code, out } = await install();
    expect(code).toBe(1);
    expect(out).toContain("without sudo");
    expect(log()).toEqual([]);
    untouched();
  });

  test("an account that cannot change the applications folder gets a sentence", async () => {
    const { install, apps, untouched } = setup("Darwin", "arm64");
    chmodSync(apps, 0o500);
    const { code, out } = await install();
    chmodSync(apps, 0o700);
    expect(code).toBe(1);
    expect(out).toContain("administrator");
    untouched();
  });
});
