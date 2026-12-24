// A copy of the repository that a test may change, and the way to run a script in it.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MAC_SOURCES_SHIPPED } from "../../src/protocol";

export const RUNNER = join(import.meta.dir, "../..");
export const RELEASES = "https://github.com/made-up/vindu-runner/releases";
export const temp = () => mkdtempSync(join(process.env.VINDU_TEST_WORK ?? tmpdir(), "t-"));

/** Names that the export looks for. Put together here, because it reads this file too. */
export const HOLDER = "Ann O'Made" + "-Up";
export const TEAM = "AB12CD" + "34EF";
export const SIGNER = { VINDU_SIGN_IDENTITY: `Developer ID Application: ${HOLDER} (${TEAM})`, VINDU_SIGN_HOST: "signing" + "-mac", VINDU_NOTARY_KEY_ID: "NOTARY" + "KEY1" };
export const HOUSE_NAME = "made-up" + "-house.example";
export function madeUpHome() {
  const home = temp();
  mkdirSync(join(home, ".config/vindu"), { recursive: true });
  writeFileSync(join(home, ".config/vindu/private-names.txt"), `# hosts and house names\n\n${HOUSE_NAME}\n`);
  writeFileSync(join(home, ".config/vindu/signing.env"), Object.entries(SIGNER).map(([name, value]) => `${name}="${value}"\n`).join(""));
  return home;
}

/** Without the settings of the person who runs the test: no sign-in, no signing identity, no git settings. */
export const cleanEnv = (home: string, first = "") => ({
  PATH: first ? `${first}:${process.env.PATH}` : process.env.PATH!,
  HOME: home,
  TMPDIR: process.env.TMPDIR,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  ...Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((who) => [[`GIT_${who}_NAME`, "Test"], [`GIT_${who}_EMAIL`, "test@example.com"]])),
});

export async function run(command: string[], cwd: string, env: Record<string, string | undefined>) {
  const child = Bun.spawn(command, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([child.stdout.text(), child.stderr.text()]);
  return { code: await child.exited, out: out + err };
}

/** The same, for a step that must work. */
export async function must(command: string[], cwd: string, env: Record<string, string | undefined>) {
  const { code, out } = await run(command, cwd, env);
  if (code !== 0) throw new Error(`${command.join(" ")} failed:\n${out}`);
  return out.trim();
}

/** A repository of its own with the files of this one that belong to the runner, as they are now, in one commit. */
export async function privateCopy(env: Record<string, string | undefined>) {
  const top = await must(["git", "rev-parse", "--show-toplevel"], RUNNER, env);
  const files = (await must(["git", "ls-files", "-co", "--exclude-standard", "runner", "runner-personal"], top, env)).split("\n");
  const copy = temp();
  for (const file of files) {
    mkdirSync(dirname(join(copy, file)), { recursive: true });
    cpSync(join(top, file), join(copy, file));
  }
  writeFileSync(join(copy, "private.txt"), "not a file of the runner\n");
  // As if a person had tried the personal sources of this version.
  mkdirSync(join(copy, "tests/m4"), { recursive: true });
  writeFileSync(join(copy, "tests/m4/scope.txt"), `features: items\nmac sources: ${MAC_SOURCES_SHIPPED.join() || "none"}\n`);
  await must(["git", "init", "-q"], copy, env);
  await commit(copy, env);
  return copy;
}

export async function commit(repo: string, env: Record<string, string | undefined>) {
  await must(["git", "add", "-A"], repo, env);
  await must(["git", "commit", "-q", "--allow-empty", "-m", "test"], repo, env);
}
