// The whole way of a release, with a local bare repository in place of GitHub: export, one commit, release.sh, check-release.sh,
// and the real install.sh on this Mac. run.sh starts this file and gives the folder VINDU_TEST_WORK, where the release stays
// for the test on Linux. Without the signing settings of this Mac the app is signed ad hoc, and stand-ins speak for Apple.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { FakeServer } from "../../scripts/fake-server";
import { MAC_SOURCES_SHIPPED, RUNNER_VERSION } from "../../src/protocol";
import { cleanEnv, commit, madeUpHome, must, privateCopy, RELEASES, run, temp } from "./helpers";

setDefaultTimeout(300_000);

const FILES = ["SHA256SUMS", "install.sh", "vindu-darwin-arm64.zip", "vindu-linux-arm64", "vindu-linux-x64"];
const signed = existsSync(join(homedir(), ".config/vindu/signing.env"));
const fakes = temp();
const calls = join(fakes, "calls");
function script(path: string, text: string) {
  writeFileSync(path, `#!/bin/bash\n${text}\n`);
  chmodSync(path, 0o755);
}
script(join(fakes, "gh"), `echo "gh $*" >> "${calls}"\nfor file in "$@"; do case $file in dist/release/*) shasum -a 256 "$file" >> "${calls}" ;; esac; done`);
if (!signed) {
  script(join(fakes, "spctl"), `echo "spctl $*" >> "${calls}"\nexit \${APPLE_REFUSES:-0}`);
  script(join(fakes, "xcrun"), `echo "xcrun $*" >> "${calls}"\nexit \${NO_TICKET:-0}`);
}
const called = () => (existsSync(calls) ? readFileSync(calls, "utf8") : "");

const exportEnv = cleanEnv(madeUpHome());
const releaseEnv = {
  ...cleanEnv(signed ? homedir() : temp(), fakes),
  // Bun's programs for other systems are in the real home folder, and docker's address too.
  BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? join(homedir(), ".bun/install/cache"),
  DOCKER_HOST: process.env.DOCKER_HOST ?? (await must(["docker", "context", "inspect", "-f", "{{.Endpoints.docker.Host}}"], "/", process.env)),
};

const bare = temp();
/** A clone of the "public" repository in which the next commit of a release is made. */
const clone = join(temp(), "clone");
const releaseSh = (args: string[], env = {}) => run(["bash", "scripts/release.sh", ...args], clone, { ...releaseEnv, ...env });
const good = join(process.env.VINDU_TEST_WORK ?? temp(), "release");

beforeAll(async () => {
  const repo = await privateCopy(exportEnv);
  await must(["git", "init", "-q", "--bare", "-b", "main"], bare, exportEnv);
  await must(["git", "clone", "-q", bare, clone], bare, exportEnv);

  // Two releases, as the head of export-public.sh says. The second one lost a file.
  for (const number of [1, 2]) {
    if (number === 2) {
      rmSync(join(repo, "runner/LICENSE"));
      const list = join(repo, "runner/scripts/public-files.txt");
      writeFileSync(list, readFileSync(list, "utf8").replace("runner/LICENSE\n", ""));
      await commit(repo, exportEnv);
    }
    const folder = join(temp(), "public");
    const out = await must(["bash", "runner/scripts/export-public.sh", folder, RELEASES], repo, exportEnv);
    await must(["git", `--work-tree=${folder}`, "add", "-A", "-f", "."], clone, exportEnv);
    await must(["git", "commit", "-q", "-m", `vindu ${number}`], clone, exportEnv);
    await must(["git", "reset", "-q", "--hard"], clone, exportEnv);
    await must(["git", "clean", "-dfq"], clone, exportEnv);
    await must(["git", "push", "-q", "origin", "HEAD:main"], clone, exportEnv);
    expect(`public tree: ${await must(["git", "rev-parse", "main^{tree}"], bare, exportEnv)}`).toBe(out.split("\n").at(-1)!);
    expect(await must(["git", "rev-list", "--count", "main"], bare, exportEnv)).toBe(String(number));
  }
  expect(existsSync(join(clone, "LICENSE"))).toBe(false);

  if (!signed) {
    cpSync(join(clone, "macos/build.sh"), join(clone, "macos/build-real.sh"));
    script(join(clone, "macos/build.sh"), 'set -e; cd "$(dirname "$0")"; mkdir -p ../dist; bash build-real.sh --ad-hoc ../dist/app; ditto -c -k --keepParent ../dist/app/VinduRunner.app ../dist/vindu-darwin-arm64.zip');
    await commit(clone, exportEnv);
  }
});
afterAll(() => rmSync(clone, { recursive: true, force: true }));

describe("release.sh", () => {
  test("refuses a wrong version, a changed folder, a tag that exists, and vindu's own repository, before it builds", async () => {
    const refused = async (why: string, args = [RUNNER_VERSION]) => expect(await releaseSh(args)).toEqual({ code: 1, out: expect.stringContaining(why) });
    await refused("usage", []);
    await refused("usage", [RUNNER_VERSION, "--publish"]);
    await refused(RUNNER_VERSION, ["99.0.0"]);

    writeFileSync(join(clone, "new"), "");
    await refused("changes");
    rmSync(join(clone, "new"));

    for (const where of [clone, bare]) {
      await must(["git", "tag", `v${RUNNER_VERSION}`, "HEAD"], where, exportEnv);
      await refused("exists");
      await must(["git", "tag", "-d", `v${RUNNER_VERSION}`], where, exportEnv);
    }

    await must(["git", "remote", "set-url", "origin", join(bare, "gone")], clone, exportEnv);
    await refused("did not answer");
    await must(["git", "remote", "set-url", "origin", bare], clone, exportEnv);

    const own = await privateCopy(exportEnv);
    expect(await run(["bash", "runner/scripts/release.sh", RUNNER_VERSION], own, releaseEnv)).toEqual({ code: 1, out: expect.stringContaining("public repository") });

    // And the other way round, also in a clone whose folder is called "runner".
    const runner = join(temp(), "runner");
    await must(["git", "clone", "-q", bare, runner], bare, exportEnv);
    expect(await run(["bash", "scripts/export-public.sh", join(temp(), "public"), RELEASES], runner, exportEnv)).toEqual({ code: 1, out: expect.stringContaining("own repository") });

    expect(existsSync(join(clone, "dist"))).toBe(false);
    expect(called()).toBe("");
  });

  test("makes the five files, and changes nothing outside dist", async () => {
    const files = () => readdirSync(clone, { recursive: true }).map(String).filter((f) => !/^(dist|\.git)(\/|$)/.test(f)).sort();
    const before = [files(), await must(["git", "for-each-ref"], bare, exportEnv), await must(["git", "for-each-ref"], clone, exportEnv)];
    const { code, out } = await releaseSh([RUNNER_VERSION]);
    expect([code, out]).toEqual([0, expect.stringContaining("dist/release")]);
    expect([files(), await must(["git", "for-each-ref"], bare, exportEnv), await must(["git", "for-each-ref"], clone, exportEnv)]).toEqual(before);
    expect(await must(["git", "status", "--porcelain"], clone, exportEnv)).toBe("");
    expect(called()).not.toContain("gh ");

    const release = join(clone, "dist/release");
    expect(readdirSync(release).sort()).toEqual(FILES);
    const sums = readFileSync(join(release, "SHA256SUMS"), "utf8").trim().split("\n");
    expect(sums.map((line) => line.replace(/^[0-9a-f]{64} {2}/, "")).sort()).toEqual(FILES.slice(1));
    expect(readFileSync(join(release, "install.sh"), "utf8")).toContain(`releases='${RELEASES}'\n`);
    cpSync(release, good, { recursive: true });
  });

  /** Both build scripts need bun, so nothing can be built with this one. */
  const noBuild = temp();
  script(join(noBuild, "bun"), `echo "bun $*" >> "${calls}"\nexit 1`);
  const draft = () => releaseSh([RUNNER_VERSION, "--draft"], { PATH: `${noBuild}:${releaseEnv.PATH}` });

  test("with --draft it refuses files that are not whole, not right or not of this commit, and uploads and builds nothing", async () => {
    const release = join(clone, "dist/release");
    const sums = join(release, "SHA256SUMS");
    const wrong: Record<string, () => unknown> = {
      "no files": () => rmSync(join(clone, "dist"), { recursive: true }),
      "a file that is missing": () => rmSync(join(release, "vindu-linux-x64")),
      "a file too many": () => writeFileSync(join(release, ".notes"), ""),
      "a changed file": () => appendFileSync(join(release, "vindu-linux-arm64"), "x"),
      "a file without a checksum": () => writeFileSync(sums, readFileSync(sums, "utf8").replace(/^.*install\.sh\n/m, "")),
      "files of an older commit": () => commit(clone, exportEnv),
    };
    const dist = join(temp(), "dist");
    cpSync(join(clone, "dist"), dist, { recursive: true });
    const head = await must(["git", "rev-parse", "HEAD"], clone, exportEnv);
    const passed: string[] = [];
    for (const [what, breakIt] of Object.entries(wrong)) {
      await breakIt();
      const { code, out } = await draft();
      if (code !== 1 || !out.includes("without --draft")) passed.push(`${what} -> ${code} ${out}`);
      await must(["git", "reset", "-q", "--hard", head], clone, exportEnv);
      rmSync(join(clone, "dist"), { recursive: true, force: true });
      cpSync(dist, join(clone, "dist"), { recursive: true });
    }
    expect(passed).toEqual([]);
    expect(called()).not.toMatch(/^(gh|bun) /m);
  });

  test("with --draft it makes a draft of this commit with the files that are there, builds nothing and publishes nothing", async () => {
    expect(await draft()).toMatchObject({ code: 0 });
    expect(called()).not.toMatch(/^bun /m);
    const lines = called().split("\n").filter((line) => line.startsWith("gh "));
    expect(lines).toHaveLength(1);
    for (const part of [`gh release create v${RUNNER_VERSION} --draft `, "--repo made-up/vindu-runner ", `--target ${await must(["git", "rev-parse", "HEAD"], clone, exportEnv)} `]) expect(lines[0]).toContain(part);
    expect(lines[0].split(" ").filter((word) => word.startsWith("dist/release/")).sort()).toEqual(FILES.map((name) => `dist/release/${name}`));
    // `good` holds the files of the first call.
    const uploaded = called().split("\n").filter((line) => /^[0-9a-f]{64} /.test(line)).sort();
    expect(uploaded).toEqual((await must(["bash", "-c", 'shasum -a 256 * | sed "s|  |  dist/release/|"'], good, releaseEnv)).split("\n").sort());
    expect(await must(["git", "tag"], bare, exportEnv)).toBe("");
  });
});

describe("check-release.sh", () => {
  const check = (where: string, env = {}, version = RUNNER_VERSION) => run(["bash", join(clone, "scripts/check-release.sh"), where, version], "/", { ...releaseEnv, ...env });
  const sum = (folder: string) => must(["bash", "-c", "shasum -a 256 install.sh vindu-* > SHA256SUMS"], folder, releaseEnv);
  const edit = (file: string, change: (text: string) => string) => writeFileSync(file, change(readFileSync(file, "utf8")));

  test("accepts a good release", async () => {
    expect(await check(good)).toEqual({ code: 0, out: expect.stringContaining("is complete") });
    if (!signed) for (const line of ["spctl --assess --type execute", "xcrun stapler validate"]) expect(called()).toContain(line);
  });

  // One broken copy per rule, and what the script says about it.
  const broken: Record<string, [string, (folder: string) => unknown]> = {
    "a file that is missing": ["missing: vindu-linux-arm64", (f) => rmSync(join(f, "vindu-linux-arm64"))],
    "a file too many": ["does not belong there: notes.txt", (f) => writeFileSync(join(f, "notes.txt"), "")],
    "three checksum lines for one file": ["SHA256SUMS", (f) => edit(join(f, "SHA256SUMS"), (text) => text.replace(/^.*vindu-linux-x64\n/m, "$&$&$&"))],
    "a file without a checksum line": ["SHA256SUMS", (f) => edit(join(f, "SHA256SUMS"), (text) => text.replace(/^.*install\.sh\n/m, ""))],
    "one changed byte": ["checksum of vindu-linux-x64", (f) => {
      const bytes = readFileSync(join(f, "vindu-linux-x64"));
      bytes[bytes.length >> 1] ^= 1;
      writeFileSync(join(f, "vindu-linux-x64"), bytes);
    }],
    "an install.sh with the placeholder": ["install.sh has no release address", (f) => (edit(join(f, "install.sh"), (text) => text.replace(RELEASES, "@VINDU_RELEASES" + "@")), sum(f))],
    "an older program for Linux": ["vindu-linux-arm64 says it is version 0.0.1", async (f) => {
      const code = join(f, "old.ts");
      writeFileSync(code, 'console.log("0.0.1");');
      await must(["bun", "build", "--compile", "--target=bun-linux-arm64", code, "--outfile", join(f, "vindu-linux-arm64")], f, releaseEnv);
      for (const name of readdirSync(f)) if (!FILES.includes(name)) rmSync(join(f, name));
      await sum(f);
    }],
    "an app without a signature": ["signature of the Mac app", async (f) => {
      await must(["ditto", "-x", "-k", "vindu-darwin-arm64.zip", "app"], f, releaseEnv);
      await must(["codesign", "--remove-signature", "app/VinduRunner.app"], f, releaseEnv);
      await must(["ditto", "-c", "-k", "--keepParent", "app/VinduRunner.app", "vindu-darwin-arm64.zip"], f, releaseEnv);
      rmSync(join(f, "app"), { recursive: true });
      await sum(f);
    }],
  };
  for (const [what, [why, breakIt]] of Object.entries(broken)) {
    test(`refuses ${what}`, async () => {
      const folder = join(temp(), "release");
      cpSync(good, folder, { recursive: true });
      await breakIt(folder);
      expect(await check(folder)).toEqual({ code: 1, out: expect.stringContaining(why) });
    });
  }

  test("refuses another version than the one that was asked for", async () => {
    expect(await check(good, {}, "99.0.0")).toEqual({ code: 1, out: expect.stringContaining(`says it is version ${RUNNER_VERSION}, not 99.0.0`) });
  });

  test.if(!signed)("refuses an app that Apple refuses, or without Apple's ticket", async () => {
    expect(await check(good, { APPLE_REFUSES: "3" })).toEqual({ code: 1, out: expect.stringContaining("macOS does not accept") });
    expect(await check(good, { NO_TICKET: "65" })).toEqual({ code: 1, out: expect.stringContaining("ticket") });
    // Without the stand-ins: the real macOS refuses this app, which is signed ad hoc.
    expect(await check(good, { PATH: process.env.PATH })).toEqual({ code: 1, out: expect.stringContaining("macOS does not accept") });
  });

  test("fails when a tool is missing, and names it", async () => {
    const few = temp();
    for (const name of ["bash", "dirname", "mktemp", "rm", "uname"]) script(join(few, name), `exec ${Bun.which(name)} "$@"`);
    expect(await check(good, { PATH: few })).toEqual({ code: 1, out: expect.stringContaining("docker") });
    expect(await check(good, { DOCKER_HOST: "unix:///nonexistent" })).toEqual({ code: 1, out: expect.stringContaining("Docker does not run") });
  });

  describe("on a releases page", () => {
    /** GitHub, as far as the script asks it. curl reaches it through a stand-in that changes the address. */
    async function page(change: (assets: string[]) => string[] = (a) => a, tag = `v${RUNNER_VERSION}`, address = RELEASES) {
      const seen: string[] = [];
      const server = Bun.serve({
        port: 0, hostname: "127.0.0.1",
        fetch(request) {
          const path = new URL(request.url).pathname;
          seen.push(path);
          if (request.headers.has("authorization") || request.headers.has("cookie")) return new Response("", { status: 400 });
          if (path === "/api.github.com/repos/made-up/vindu-runner/releases/latest") return Response.json({ tag_name: tag, body: null, assets: change(FILES).map((name) => ({ name, label: null })) });
          const name = path.replace("/github.com/made-up/vindu-runner/releases/latest/download/", "");
          return FILES.includes(name) ? new Response(Bun.file(join(good, name))) : new Response("", { status: 404 });
        },
      });
      const bin = temp();
      script(join(bin, "curl"), `args=(); for a in "$@"; do case $a in --proto*) ;; =https) ;; *) args+=("\${a/https:\\/\\//${server.url.href}}") ;; esac; done; exec /usr/bin/curl "\${args[@]}"`);
      const result = await check(address, { PATH: `${bin}:${releaseEnv.PATH}` });
      await server.stop(true);
      return { ...result, seen };
    }

    test("downloads all five files without a sign-in and accepts them", async () => {
      const { code, out, seen } = await page();
      expect([code, out]).toEqual([0, expect.stringContaining("is complete")]);
      for (const name of FILES) expect(seen).toContain(`/github.com/made-up/vindu-runner/releases/latest/download/${name}`);
    });

    test("refuses a file too many, a missing one, another newest version, and an install.sh of another address", async () => {
      expect(await page((a) => [...a, "extra.zip"])).toMatchObject({ code: 1, out: expect.stringContaining("does not belong there: extra.zip") });
      expect(await page((a) => a.slice(1))).toMatchObject({ code: 1, out: expect.stringContaining("missing: SHA256SUMS") });
      expect(await page(undefined, "v0.0.1")).toMatchObject({ code: 1, out: expect.stringContaining("v0.0.1") });
      expect(await page(undefined, undefined, "https://github.com/someone/else/releases")).toMatchObject({ code: 1 });
    });
  });
});

test("the real install.sh refuses the release when one byte of the Mac app was changed, and installs nothing", async () => {
  const folder = join(temp(), "release");
  cpSync(good, folder, { recursive: true });
  const zip = join(folder, "vindu-darwin-arm64.zip");
  const bytes = readFileSync(zip);
  bytes[bytes.length >> 1] ^= 1;
  writeFileSync(zip, bytes);
  const [home, apps] = [temp(), temp()];
  expect(await run(["sh", join(good, "install.sh"), "--from", folder, "--apps", apps], home, cleanEnv(home))).toEqual({ code: 1, out: expect.stringContaining("The checksum of vindu-darwin-arm64.zip is wrong") });
  expect([readdirSync(home), readdirSync(apps)]).toEqual([[], []]);
});

test("the real install.sh installs the release on this Mac, in a temporary home folder, and connects it", async () => {
  // Turning the login item on would change this Mac, so the program in this copy of the app leaves that one step out.
  // The rest is the release. The login item itself is tested in a virtual machine: test/macos/run.sh.
  const folder = join(temp(), "release");
  cpSync(good, folder, { recursive: true });
  await must(["ditto", "-x", "-k", "vindu-darwin-arm64.zip", "app"], folder, releaseEnv);
  const program = join(folder, "app/VinduRunner.app/Contents/MacOS/vindu");
  await must(["mv", program, `${program}-real`], folder, releaseEnv);
  script(program, 'case "$*" in "service status") echo "not found" ;; "service on") echo enabled ;; *) exec "$0-real" "$@" ;; esac');
  // macOS kills a program with a Developer ID signature that is not in its own app any more, so the changed app is signed again, from the inside out.
  const app = "app/VinduRunner.app";
  await must(["codesign", "-f", "-s", "-", "--options", "runtime", "--entitlements", join(clone, "macos/app.entitlements"), `${program}-real`], folder, releaseEnv);
  await must(["codesign", "-f", "-s", "-", app], folder, releaseEnv);
  await must(["ditto", "-c", "-k", "--keepParent", app, "vindu-darwin-arm64.zip"], folder, releaseEnv);
  await must(["bash", "-c", "shasum -a 256 install.sh vindu-* > SHA256SUMS"], folder, releaseEnv);

  const [home, apps] = [temp(), temp()];
  const server = new FakeServer();
  const listener = server.listen();
  // Without this stand-in after-install.sh starts the real vindu of this Mac anew, and that one may not come back.
  const bin = temp();
  script(join(bin, "launchctl"), "exit 113");
  const { code, out } = await run(["sh", join(good, "install.sh"), "--from", folder, "--apps", apps, "--server", listener.url.origin], home, cleanEnv(home, bin));
  await listener.stop(true);
  expect([code, out]).toEqual([0, expect.stringContaining(`vindu ${RUNNER_VERSION} is installed.`)]);
  expect(out).toContain("Connected as studio");
  expect(server.to("/pair")).toHaveLength(1);
  expect(readdirSync(apps).sort()).toEqual([...(MAC_SOURCES_SHIPPED.length ? ["VinduPersonal.app"] : []), "VinduRunner.app"]);
  await must(["codesign", "--verify", "--strict", join(apps, "VinduRunner.app")], home, cleanEnv(home));
  expect(await must([join(home, ".local/bin/vindu"), "--version"], home, cleanEnv(home))).toBe(RUNNER_VERSION);
  expect(existsSync(join(home, ".vindu/tokens.json"))).toBe(true);
  expect(existsSync(join(home, "Library/LaunchAgents"))).toBe(false);
});
