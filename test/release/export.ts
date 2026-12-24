// scripts/export-public.sh. run.sh starts this file. "bun test" does not, because the public copy has nothing to export.
import { beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, commit, HOLDER, HOUSE_NAME, madeUpHome, must, privateCopy, RELEASES, run, SIGNER, TEAM, temp } from "./helpers";

setDefaultTimeout(60_000);

const home = madeUpHome();
const env = cleanEnv(home);
const repo = await privateCopy(env);
const clean = await must(["git", "rev-parse", "HEAD"], repo, env);
beforeEach(() => must(["git", "reset", "-q", "--hard", clean], repo, env));

const LIST = "runner/scripts/public-files.txt";
const exportTo = (out = join(temp(), "public"), address = RELEASES, other = {}) => run(["bash", "runner/scripts/export-public.sh", out, address], repo, { ...env, ...other }).then((result) => ({ ...result, folder: out }));
const files = (folder: string) => readdirSync(folder, { recursive: true }).map(String).filter((f) => !statSync(join(folder, f)).isDirectory()).sort();
const hash = (out: string) => /^public tree: ([0-9a-f]{40})$/m.exec(out)?.[1];

/** It stopped, wrote nothing, and said why. */
function refused({ code, out, folder }: Awaited<ReturnType<typeof exportTo>>, ...why: string[]) {
  for (const text of why) expect(out).toContain(text);
  expect([code, hash(out), existsSync(folder) ? files(folder) : []]).toEqual([1, undefined, []]);
}

describe("a clean copy", () => {
  test("has the listed files and nothing else: no history, no other file of the repository", async () => {
    const { code, out, folder } = await exportTo();
    expect([code, out]).toEqual([0, expect.stringMatching(/public tree: [0-9a-f]{40}\n$/)]);
    const list = readFileSync(join(repo, LIST), "utf8").split("\n").filter((line) => line && !line.startsWith("#"));
    expect(list.length).toBeGreaterThan(50);
    expect(files(folder)).toEqual(list.map((path) => path.replace(/^runner\//, "")).sort());
    for (const file of [".github/workflows/build.yml", "LICENSE", "README.md", "install.sh"]) expect(files(folder)).toContain(file);
    expect(existsSync(join(folder, ".git"))).toBe(false);
  });

  test("has the releases address in install.sh and in the README, and the rest unchanged", async () => {
    const { folder } = await exportTo();
    expect(readFileSync(join(folder, "install.sh"), "utf8")).toContain(`releases='${RELEASES}'\n`);
    expect(readFileSync(join(folder, "README.md"), "utf8")).toContain(`curl -fsSL ${RELEASES}/latest/download/install.sh | sh\n`);
    for (const file of files(folder)) {
      if (!["install.sh", "README.md"].includes(file)) expect(readFileSync(join(folder, file)).equals(readFileSync(join(repo, file.startsWith("runner-personal/") ? "" : "runner", file)))).toBe(true);
    }
  });

  test("has the address of the public repository when none is given", async () => {
    const out = join(temp(), "public");
    await must(["bash", "runner/scripts/export-public.sh", out], repo, env);
    const address = "https://github.com/dotnetfactory/vindu-runner/releases";
    expect(readFileSync(join(out, "install.sh"), "utf8")).toContain(`releases='${address}'\n`);
    expect(readFileSync(join(out, "README.md"), "utf8")).toContain(`curl -fsSL ${address}/latest/download/install.sh | sh\n`);
  });

  test("holds what is committed, not what lies in the working folder", async () => {
    const before = hash((await exportTo()).out);
    appendFileSync(join(repo, "runner/src/cli.ts"), "// changed, not committed\n");
    writeFileSync(join(repo, "runner/notes.txt"), "never added");
    expect(hash((await exportTo()).out)).toBe(before!);
    rmSync(join(repo, "runner/notes.txt"));
  });

  test("has the tree hash that git gives the same files, twice the same, and another one after one changed byte", async () => {
    const first = await exportTo();
    const second = await exportTo();
    expect(hash(first.out)).toBe(hash(second.out)!);

    await must(["git", "init", "-q"], first.folder, env);
    await commit(first.folder, env);
    expect(await must(["git", "rev-parse", "HEAD^{tree}"], first.folder, env)).toBe(hash(first.out)!);

    const file = join(repo, "runner/src/cli.ts");
    writeFileSync(file, readFileSync(file, "utf8").replace("The vindu command", "the vindu command"));
    await commit(repo, env);
    expect(hash((await exportTo()).out)).not.toBe(hash(first.out)!);
  });

  test("can be written into a folder that is there and empty, with a space in its name", async () => {
    const out = join(temp(), "a b");
    mkdirSync(out);
    expect((await exportTo(out)).code).toBe(0);
  });
});

describe("it writes nothing", () => {
  test("into a folder that is not empty", async () => {
    const out = temp();
    writeFileSync(join(out, ".hidden"), "");
    const { code, out: said } = await exportTo(out);
    expect([code, said, files(out)]).toEqual([1, expect.stringContaining("not empty"), [".hidden"]]);
  });

  test("when a file of the runner is not on the list", async () => {
    writeFileSync(join(repo, "runner/src/new.ts"), "export {};\n");
    await commit(repo, env);
    refused(await exportTo(), "runner/src/new.ts", "public-files.txt");
    await must(["git", "reset", "-q", "--hard", clean], repo, env);
    mkdirSync(join(repo, "runner-personal"), { recursive: true });
    writeFileSync(join(repo, "runner-personal/Agent.swift"), "");
    await commit(repo, env);
    refused(await exportTo(), "runner-personal/Agent.swift");
    appendFileSync(join(repo, LIST), "runner-personal/Agent.swift\n");
    await commit(repo, env);
    expect(files((await exportTo()).folder)).toContain("runner-personal/Agent.swift");
  });

  test("when the list names a file that is not there, or one outside the runner", async () => {
    for (const path of ["runner/src/gone.ts", "private.txt"]) {
      await must(["git", "reset", "-q", "--hard", clean], repo, env);
      appendFileSync(join(repo, LIST), `${path}\n`);
      await commit(repo, env);
      refused(await exportTo(), path);
    }
  });

  test("when the Mac app would have personal sources that nobody has tried with real accounts", async () => {
    const [scope, protocol] = [join(repo, "tests/m4/scope.txt"), join(repo, "runner/src/protocol.ts")];
    const list = async (names: string, text = readFileSync(protocol, "utf8")) => {
      writeFileSync(protocol, text.replace(/(MAC_SOURCES_SHIPPED: readonly string\[\] = )\[.*\]/, `$1[${names}]`));
      await commit(repo, env);
    };
    await list('"mail", "safari"');
    for (const checked of [undefined, "", "mac sources: none\n", "mac sources: mail\n", "mac sources: mail,messages,safari\n"]) {
      if (checked === undefined) rmSync(scope);
      else writeFileSync(scope, checked);
      await commit(repo, env);
      refused(await exportTo(), "MAC_SOURCES_SHIPPED", "mail,safari");
    }
    writeFileSync(scope, "features: items\nmac sources: mail,safari\n");
    await list('"mail", "safari"');
    expect((await exportTo()).code).toBe(0);
    rmSync(scope);
    await list("");
    expect((await exportTo()).code).toBe(0);
    // A list that the script cannot read must not count as an empty one.
    await list("", readFileSync(protocol, "utf8").replace("export const MAC_SOURCES_SHIPPED", "export let MAC_SOURCES_SHIPPED"));
    refused(await exportTo(), "MAC_SOURCES_SHIPPED");
  });

  test("when a file is a link, because it could point anywhere", async () => {
    rmSync(join(repo, "runner/LICENSE"));
    symlinkSync("../private.txt", join(repo, "runner/LICENSE"));
    await commit(repo, env);
    refused(await exportTo(), "runner/LICENSE");
  });

  test("without a proper releases address", async () => {
    for (const address of ["", "http://github.com/a/b/releases", "https://github.com/a/b", "https://github.com/a/b/releases/", "https://example.com/a/b/releases", "https://github.com/a/b'c/releases"]) refused(await exportTo(undefined, address), "address");
  });

  test("without the file of private names, because then nobody has looked for them", async () => {
    refused(await exportTo(undefined, undefined, { HOME: temp() }), "private-names.txt");
  });

  test("with a file of private names that holds none", async () => {
    const other = madeUpHome();
    writeFileSync(join(other, ".config/vindu/private-names.txt"), "# hosts\n \n");
    refused(await exportTo(undefined, undefined, { HOME: other }), "private-names.txt");
  });

  test("without the name of the certificate, because then nobody has looked for it", async () => {
    const other = madeUpHome();
    const signing = join(other, ".config/vindu/signing.env");
    for (const text of ["", `VINDU_SIGN_HOST=${SIGNER.VINDU_SIGN_HOST}\n`, `VINDU_SIGN_IDENTITY="${HOLDER}"\n`]) {
      writeFileSync(signing, text);
      refused(await exportTo(undefined, undefined, { HOME: other }), "VINDU_SIGN_IDENTITY");
    }
    rmSync(signing);
    refused(await exportTo(undefined, undefined, { HOME: other }), "VINDU_SIGN_IDENTITY");
  });

  test("when install.sh or the README has no place for the address", async () => {
    for (const file of ["install.sh", "README.md"]) {
      await must(["git", "reset", "-q", "--hard", clean], repo, env);
      const path = join(repo, "runner", file);
      writeFileSync(path, readFileSync(path, "utf8").replaceAll("@VINDU_RELEASES" + "@", RELEASES));
      await commit(repo, env);
      refused(await exportTo(), file);
    }
  });
});

// Each text is put together here, so that this file, which is public too, does not hold it.
const long = "Ab3".repeat(12);
const PLANTS: Record<string, string[]> = {
  "a secret": [
    "vdd_" + long, "vdk_" + long, "vds_" + long, "vdt_" + long, "vdp_" + long,
    "rk_live_" + long, "sk_test_" + long, "sk_" + long, "whsec_" + long, "sk-ant-api03-" + long, "ghp_" + long, "github_pat_" + long,
    "dop_v1_" + long, "AKIA" + "ABCD2345".repeat(2), "AIza" + long.slice(0, 35), "GOCSPX-" + long, "xoxb-" + "1234567890-abc", "eyJhbGciOiJIUzI1NiJ9" + ".eyJzdWIiOiIxIn0",
    "-----BEGIN " + "PRIVATE KEY-----", "-----BEGIN " + "OPENSSH PRIVATE KEY-----", "postgresql://app:" + "letmein@db/app",
  ],
  "a private path": ["/Users" + "/ann/src", "/home" + "/ann/.config"],
  "an internal host name": ["build-mac.tail1a2b3" + ".ts.net", "nas" + ".internal", "printer" + ".local"],
  "a private name": [SIGNER.VINDU_SIGN_IDENTITY, HOLDER, TEAM, SIGNER.VINDU_SIGN_HOST, SIGNER.VINDU_NOTARY_KEY_ID, HOUSE_NAME, HOUSE_NAME.toUpperCase()],
  "an email address": ["ann@made-up" + ".org", "sales@vindu" + ".day"],
  "a private document": ["https://docs.google" + ".com/document/d/1", "https://linear" + ".app/a/issue/1", "https://www.notion" + ".so/page", "docs/" + "vault-vindu/README.md", "see T-" + "030", "ELI-" + "123", "GATE-" + "public-name"],
  "a placeholder": ["@SOME" + "_NAME@", "// TO" + "DO: write this", "FIX" + "ME", "lorem " + "ipsum"],
};

describe("it stops on", () => {
  for (const [what, texts] of Object.entries(PLANTS)) {
    test(`${what}, says where, and does not repeat it`, async () => {
      const file = join(repo, "runner/src/queue.ts");
      const line = readFileSync(file, "utf8").split("\n").length;
      const plant = (text: string) => writeFileSync(file, `${readFileSync(file, "utf8")}// ${text} \n`);
      const wrong: string[] = [];
      for (const text of texts) {
        await must(["git", "reset", "-q", "--hard", clean], repo, env);
        plant(text);
        await commit(repo, env);
        const result = await exportTo();
        const right = result.code === 1 && result.out.includes(`src/queue.ts:${line}: ${what}`) && !result.out.includes(text) && !existsSync(result.folder);
        if (!right) wrong.push(`${text} -> ${result.code} ${result.out}`);
      }
      expect(wrong).toEqual([]);
    });
  }

  test("all of them at once, and names each place", async () => {
    const all = Object.entries(PLANTS).map(([what, [text]]) => [what, text]);
    writeFileSync(join(repo, "runner/linux/service.d.ts"), all.map(([, text]) => `// ${text}\n`).join(""));
    await commit(repo, env);
    const { code, out } = await exportTo();
    expect(code).toBe(1);
    all.forEach(([what], i) => expect(out).toContain(`linux/service.d.ts:${i + 1}: ${what}`));
  });

  test("a private name in a file name, and one in a binary file", async () => {
    writeFileSync(join(repo, `runner/docs/${HOUSE_NAME}.md`), "");
    appendFileSync(join(repo, LIST), `runner/docs/${HOUSE_NAME}.md\n`);
    await commit(repo, env);
    refused(await exportTo(), "scripts/public-files.txt:", "a private name");

    await must(["git", "reset", "-q", "--hard", clean], repo, env);
    writeFileSync(join(repo, "runner/LICENSE"), Buffer.concat([Buffer.from([0, 1, 255, 10]), Buffer.from(HOUSE_NAME)]));
    await commit(repo, env);
    refused(await exportTo(), "LICENSE:2: a private name");
  });

  test("a name from the environment, when there is no signing.env", async () => {
    const bare = madeUpHome();
    rmSync(join(bare, ".config/vindu/signing.env"));
    appendFileSync(join(repo, "runner/src/queue.ts"), `// ${SIGNER.VINDU_SIGN_HOST}\n`);
    await commit(repo, env);
    refused(await exportTo(undefined, undefined, { HOME: bare, ...SIGNER }), "a private name");
  });

  test("the last name of a file without a last line end, and on each value of a signing.env however it is written", async () => {
    const other = madeUpHome();
    const folder = join(other, ".config/vindu");
    writeFileSync(join(folder, "private-names.txt"), `${"first"}-house\n${HOUSE_NAME}`);
    const names = [HOUSE_NAME, SIGNER.VINDU_SIGN_HOST, HOLDER, TEAM];
    writeFileSync(join(repo, "runner/linux/service.d.ts"), names.map((name) => `// ${name}\n`).join(""));
    await commit(repo, env);
    const { VINDU_SIGN_HOST: host, VINDU_SIGN_IDENTITY: identity } = SIGNER;
    const ran = join(other, "ran");
    for (const text of [
      `VINDU_SIGN_HOST='${host}'\nVINDU_SIGN_IDENTITY="${identity}"`,
      `VINDU_NOTARY_KEY=$(touch ${ran})\nVINDU_SIGN_HOST=${host}\nVINDU_SIGN_IDENTITY=${identity}`,
      `export VINDU_SIGN_HOST="${host}" # the Mac\n  export VINDU_SIGN_IDENTITY="${identity}" # until 2030`,
    ]) {
      writeFileSync(join(folder, "signing.env"), text);
      refused(await exportTo(undefined, undefined, { HOME: other }), ...names.map((_, i) => `linux/service.d.ts:${i + 1}: a private name`));
    }
    expect(existsSync(ran)).toBe(false); // the file is read, not run, as in macos/build.sh
  });

  test("the name of a certificate that is not in the settings", async () => {
    appendFileSync(join(repo, "runner/src/queue.ts"), `// Developer ID Installer: Bob ${"Other"} (${"QX7RT" + "55PLM"})\n`);
    await commit(repo, env);
    refused(await exportTo(), "src/queue.ts:", "a private name");
  });
});

test("the support address, made-up addresses and short token prefixes are allowed", async () => {
  appendFileSync(join(repo, "runner/src/queue.ts"), "// support@vindu.day, me@example.com, vdd_, rk_live_made_up, ~/.local/bin, bun@1.4.3\n");
  await commit(repo, env);
  expect(await exportTo()).toMatchObject({ code: 0 });
});

test("the copy passes its own checks and builds, away from this repository", async () => {
  const { folder } = await exportTo();
  // Of the real home folder only bun's store of packages, so nothing is downloaded a second time.
  const own = { ...process.env, HOME: temp(), BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? join(process.env.HOME!, ".bun/install/cache") };
  await must(["bun", "install", "--frozen-lockfile"], folder, own);
  await must(["bunx", "tsc", "--noEmit"], folder, own);
  await must(["bun", "test"], folder, own);
  await must(["bash", "scripts/build.sh"], folder, own);
  expect((await run([join(folder, "dist/vindu"), "--version"], folder, own)).code).toBe(0);
}, 600_000);
