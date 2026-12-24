import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PRIVATE_FOLDERS } from "../../src/sources/folders";
import { git } from "../../src/sources/git";
import { runProgram } from "../../src/sources/program";
import { newHome } from "../core/helpers";
import { DAY, doc, HOUR, madeUp, MIN, NOON, points, put, runner } from "./helpers";

const zone = process.env.TZ;
beforeEach(() => void (process.env.TZ = "America/New_York")); // NOON is 7:00 there
afterEach(() => void (process.env.TZ = zone ?? "UTC"));

const QUARTER = 15 * MIN;
const ME = "me@example.com";

function machine() {
  const home = realpathSync(newHome());
  put(join(home, ".gitconfig"), `[user]\n\temail = ${ME}\n\tname = Made Up\n[init]\n\tdefaultBranch = main\n`);
  const sh = (cwd: string, args: string[], env = {}) => {
    const { exitCode, stdout, stderr } = Bun.spawnSync(["git", ...args], { cwd, env: { PATH: process.env.PATH, HOME: home, ...env } });
    if (exitCode) throw new Error(`git ${args.join(" ")}: ${stderr}`);
    return stdout.toString().trim();
  };
  const repo = (...path: string[]) => {
    const folder = join(home, ...path);
    mkdirSync(folder, { recursive: true });
    sh(folder, ["init", "-q"]);
    return folder;
  };
  let n = 0;
  const commit = (folder: string, at: number, email = ME, committed = at) =>
    sh(folder, ["commit", "-q", "--allow-empty", "-m", `secret message ${n++}`], { GIT_AUTHOR_DATE: `@${at} +0000`, GIT_COMMITTER_DATE: `@${committed} +0000`, GIT_AUTHOR_EMAIL: email });
  const src = join(home, "src");
  return { home, src, sh, repo, commit, run: runner(git({ home }), { folders: [src] }) };
}
const problem = (promise: Promise<unknown>) => promise.then(() => undefined, (e) => e);

test("names, types and units are those of the data model, and real names are only labels and values", async () => {
  const { repo, commit, run } = machine();
  commit(repo("src", "secret-shop"), NOON - MIN);
  const { memory: _, ...sent } = await run(NOON);
  expect(sent.definitions).toEqual([
    { key: "git.repo_1.commits", type: "series", unit: "count", label: "secret-shop", intervalSec: 900 },
    { key: "git.activity", type: "latest", label: "Commits by hour", intervalSec: 900 },
  ]);
  expect(doc(sent, "git.activity")).toEqual({ repos: [{ repo: 1, name: "secret-shop", dates: ["2026-12-23"], hours: [[6]], commits: [[1]] }] });
  expect(JSON.stringify(sent)).not.toMatch(/secret message|example\.com|Made Up|\/src/);
});

test("commits since the last run that worked, with zeros", async () => {
  const { src, repo, commit, run } = machine();
  const [a, b] = [repo("src", "a"), repo("src", "b")];
  commit(a, NOON - 10 * MIN);
  commit(a, NOON - HOUR); // before the last full interval: the first run does not count it
  commit(b, NOON - 20 * MIN);
  expect((await run(NOON)).points).toEqual([
    { key: "git.repo_1.commits", ts: NOON - QUARTER, value: 1 },
    { key: "git.repo_2.commits", ts: NOON - QUARTER, value: 0 },
  ]);
  commit(b, NOON + MIN);
  commit(b, NOON + MIN);
  commit(b, NOON + 2 * HOUR + MIN); // in the interval that is not over
  expect((await run(NOON + 5 * MIN)).points).toEqual([]);
  expect(points(await run(NOON + 2 * HOUR + 2 * MIN))).toEqual({ "git.repo_1.commits": 0, "git.repo_2.commits": 2 });
  expect(points(await run(NOON + 3 * HOUR))).toEqual({ "git.repo_1.commits": 0, "git.repo_2.commits": 1 });

  // A repository that cannot be read for a while does not lose its commits.
  commit(b, NOON + 3 * HOUR + MIN);
  renameSync(join(src, "b/.git/HEAD"), join(src, "b/.git/HEAD2"));
  const broken = await run(NOON + 4 * HOUR);
  expect([points(broken), broken.note]).toEqual([{ "git.repo_1.commits": 0 }, expect.stringContaining("1 repository could not be read")]);
  renameSync(join(src, "b/.git/HEAD2"), join(src, "b/.git/HEAD"));
  expect(points(await run(NOON + 5 * HOUR))["git.repo_2.commits"]).toBe(1);
});

test("a commit that appears late counts once: git takes the time when the message is begun", async () => {
  const { repo, commit, sh, run } = machine();
  const a = repo("src", "a");
  commit(a, NOON - HOUR * 3);
  await run(NOON);
  commit(a, NOON - 30, ME, NOON + 30);
  expect(points(await run(NOON + QUARTER))["git.repo_1.commits"]).toBe(1);
  sh(a, ["commit", "-q", "--amend", "--allow-empty", "-m", "other words"]);
  expect(points(await run(NOON + 2 * QUARTER))["git.repo_1.commits"]).toBe(0);
});

test("a clock that was ahead for a while costs no later commit", async () => {
  for (const ahead of [2 * HOUR, DAY]) {
    const { repo, commit, run } = machine();
    const a = repo("src", "a");
    await run(NOON + ahead);
    let sum = 0;
    for (let at = NOON; at <= NOON + 5 * HOUR; at += QUARTER) {
      if (at === NOON + 2 * QUARTER || at === NOON + 3 * QUARTER) commit(a, at - MIN);
      const sent = points(await run(at));
      expect(sent).toHaveProperty(["git.repo_1.commits"]);
      sum += sent["git.repo_1.commits"];
    }
    expect([ahead, sum]).toEqual([ahead, 2]);
  }
});

test("only commits by the email address of the repository's own settings", async () => {
  const { repo, commit, sh, run } = machine();
  const [a, b] = [repo("src", "a"), repo("src", "b")];
  for (const email of [ME, "someone@example.com", "me@exampleXcom", "not-me@example.com", "Me@Example.com"]) commit(a, NOON - MIN, email);
  sh(b, ["config", "user.email", "work@example.com"]);
  for (const email of [ME, "work@example.com"]) commit(b, NOON - MIN, email);
  expect(points(await run(NOON))).toEqual({ "git.repo_1.commits": 2, "git.repo_2.commits": 1 });
});

test("a repository without an email address is not sent as zero", async () => {
  const { home, src, repo, commit, run } = machine();
  commit(repo("src", "a"), NOON - MIN);
  const b = repo("src", "b");
  commit(b, NOON - MIN);
  put(join(home, ".gitconfig"), "");
  put(join(b, ".git/config"), `[core]\n\tbare = false\n[user]\n\temail = ${ME}\n`);
  const result = await run(NOON);
  expect(result.definitions!.map((d) => d.label)).toEqual(["b", "Commits by hour"]);
  expect(result.note).toContain("1 repository has no email address");
  expect(result.note).not.toContain(src);
});

test("every local branch, each commit once, without the stash and what was only fetched", async () => {
  const { repo, commit, sh, run } = machine();
  const a = repo("src", "a");
  commit(a, NOON - 10 * MIN);
  sh(a, ["checkout", "-q", "-b", "other"]);
  put(join(a, "file"), "1");
  sh(a, ["add", "file"]);
  sh(a, ["commit", "-q", "-m", "a file"], { GIT_AUTHOR_DATE: `@${NOON - 9 * MIN} +0000`, GIT_COMMITTER_DATE: `@${NOON - 9 * MIN} +0000` });
  sh(a, ["checkout", "-q", "main"]);
  commit(a, NOON - 8 * MIN);
  sh(a, ["cherry-pick", "other"]);
  put(join(a, "file"), "2");
  sh(a, ["stash"], { GIT_AUTHOR_DATE: `@${NOON - 7 * MIN} +0000`, GIT_COMMITTER_DATE: `@${NOON - 7 * MIN} +0000` });
  sh(a, ["checkout", "-q", "--detach"]);
  commit(a, NOON - 6 * MIN);
  const fetched = sh(a, ["rev-parse", "HEAD"]);
  sh(a, ["checkout", "-q", "main"]);
  sh(a, ["update-ref", "refs/remotes/origin/deep/branch", fetched]);
  expect(points(await run(NOON))["git.repo_1.commits"]).toBe(3);
  sh(a, ["checkout", "-q", "--detach", fetched]);
  expect(points(await run(NOON + MIN, { since: undefined }))["git.repo_1.commits"]).toBe(4);
});

test("a second worktree is the same repository", async () => {
  const { src, repo, commit, sh, run } = machine();
  const a = repo("src", "a");
  commit(a, NOON - MIN);
  sh(a, ["worktree", "add", "-q", join(src, "0-worktree")]);
  const { definitions, points: sent } = await run(NOON);
  expect(definitions!.map((d) => d.label)).toEqual(["a", "Commits by hour"]);
  expect(sent).toHaveLength(1);
});

test("looks in the named folder and one level below it, and an empty repository is no error", async () => {
  const { repo, commit, run } = machine();
  commit(repo("src"), NOON - MIN);
  commit(repo("src", "one"), NOON - MIN);
  commit(repo("src", "x", "two"), NOON - MIN);
  repo("src", "empty");
  const result = await run(NOON);
  expect(result.definitions!.map((d) => d.label).sort()).toEqual(["Commits by hour", "empty", "one", "src"]);
  expect(result.note).toBeUndefined();
});

test("a repository keeps its number, and the number of a removed one is not used again", async () => {
  const { src, repo, commit, run } = machine();
  const label = (r: Awaited<ReturnType<typeof run>>) => Object.fromEntries(r.definitions!.map((d) => [d.key, d.label]));
  for (const name of ["b", "c"]) commit(repo("src", name), NOON - MIN);
  expect(label(await run(NOON))).toMatchObject({ "git.repo_1.commits": "b", "git.repo_2.commits": "c" });
  rmSync(join(src, "c"), { recursive: true });
  commit(repo("src", "a"), NOON - MIN);
  const second = label(await run(NOON + QUARTER));
  expect(second).toMatchObject({ "git.repo_1.commits": "b", "git.repo_3.commits": "a" });
  expect(second).not.toHaveProperty("git.repo_2.commits");
  commit(repo("src", "c"), NOON - MIN);
  // A new pairing forgets when the last run was, not the numbers.
  expect(label(await run(NOON + 2 * QUARTER, { since: undefined }))).toMatchObject({ "git.repo_1.commits": "b", "git.repo_2.commits": "c", "git.repo_3.commits": "a" });
});

test("two repositories with the same name can be told apart", async () => {
  const { home, repo } = machine();
  repo("one", "app");
  repo("two", "app");
  const { definitions } = await runner(git({ home }), { folders: [join(home, "one"), join(home, "two")] })(NOON);
  expect(definitions!.map((d) => d.label).slice(0, 2)).toEqual(["app (1)", "app (2)"]);
});

test("a long name is not cut within an emoji, with and without a number behind it", async () => {
  const { home, repo } = machine();
  repo("one", `${"x".repeat(79)}\u{1F680}`);
  repo("one", `${"y".repeat(75)}\u{1F680}`);
  repo("two", `${"y".repeat(75)}\u{1F680}`);
  const { definitions } = await runner(git({ home }), { folders: [join(home, "one"), join(home, "two")] })(NOON);
  expect(definitions!.map((d) => d.label).slice(0, 3)).toEqual(["x".repeat(79), `${"y".repeat(75)} (2)`, `${"y".repeat(75)} (3)`]);
});

test("activity: local days and hours of the last 84 days, by the time a commit was written", async () => {
  const { repo, commit, run } = machine();
  const a = repo("src", "a");
  const today = Date.UTC(2026, 11, 23, 5) / 1000; // 0:00 in New York
  const oldest = Date.UTC(2026, 9, 1, 4) / 1000; // 83 days before, still in summer time
  commit(a, oldest - 1);
  commit(a, oldest, ME, NOON - DAY); // rebased later
  commit(a, today - 1);
  commit(a, today - 2);
  commit(a, today + 30 * MIN);
  commit(a, today + 6 * HOUR);
  repo("src", "without-commits");
  expect(doc(await run(NOON), "git.activity").repos).toEqual([{ repo: 1, name: "a", dates: ["2026-10-01", "2026-12-22", "2026-12-23"], hours: [[0], [23], [0, 6]], commits: [[1], [2], [1, 1]] }]);
});

test("activity: all 84 days of a very active owner fit, with 1,400 entries of a repository and a day", async () => {
  const home = realpathSync(newHome());
  for (let i = 0; i < 100; i++) mkdirSync(join(home, "src", `repository-${i}`, ".git"), { recursive: true });
  const answer = async (command: string[]) => {
    const i = Number(/repository-(\d+)$/.exec(command[2])?.[1]);
    const days = Array.from({ length: 84 }, (_, day) => day).filter((day) => (day + i) % 6 === 0);
    const log = days.flatMap((day) => [1, 1, 2, 3].map((hour, n) => `${NOON - day * DAY - hour * HOUR} made up ${n}`));
    return { ended: "exit" as const, code: 0, out: command.includes("log") ? log.join("\n") : ME, err: "" };
  };
  const result = await runner(git({ home, platform: "linux", run: answer }), { folders: [join(home, "src")] })(NOON);
  expect(result.note).toBeUndefined();
  const { repos } = doc(result, "git.activity");
  expect(new Set(repos.flatMap((r: any) => r.dates)).size).toBe(84);
  expect(repos.flatMap((r: any) => r.commits).flat().reduce((sum: number, n: number) => sum + n, 0)).toBe(1400 * 4);
});

test("a document that would be too large loses its oldest days, never all of them", async () => {
  const home = realpathSync(newHome());
  for (let i = 0; i < 30; i++) mkdirSync(join(home, "src", `repository-with-a-long-name-${i}`, ".git"), { recursive: true });
  const log = Array.from({ length: 80 * 24 }, (_, i) => `${NOON - i * HOUR - 60} made up`).join("\n");
  const answer = async (command: string[]) => ({ ended: "exit" as const, code: 0, out: command.includes("log") ? log : ME, err: "" });
  const result = await runner(git({ home, platform: "linux", run: answer }), { folders: [join(home, "src")] })(NOON); // the runner checks the size
  const { repos } = doc(result, "git.activity");
  expect(repos).toHaveLength(30);
  for (const { dates, hours, commits } of repos) {
    expect([dates.at(-1), hours.at(-1), commits.at(-1)]).toEqual(["2026-12-23", [0, 1, 2, 3, 4, 5, 6], Array(7).fill(1)]);
    expect([hours.length, commits.length]).toEqual([dates.length, dates.length]);
    expect(result.note).toContain(`newest ${dates.length} days`);
  }
});

test("at most 100 repositories, those with the newest commits", async () => {
  const home = realpathSync(newHome());
  for (let i = 0; i < 105; i++) mkdirSync(join(home, "src", `r${i}`, ".git"), { recursive: true });
  const answer = async (command: string[]) => ({ ended: "exit" as const, code: 0, out: command.includes("log") ? (command.some((c) => /\/r10[0-4]$/.test(c)) ? "" : `${NOON - 60} made up`) : ME, err: "" });
  const result = await runner(git({ home, platform: "linux", run: answer }), { folders: [join(home, "src")] })(NOON);
  expect(result.points).toHaveLength(100);
  expect(result.points!.every((p) => p.value === 1)).toBe(true);
  expect(result.note).toContain("100");
});

test("off until a folder is named", async () => {
  const { home, src } = machine();
  const source = git({ home });
  expect(source.onByDefault).toBe(false);
  expect(() => source.options!([], undefined)).toThrow("vindu source on git --folder");
  expect(() => source.options!(["--folder", join(home, "nowhere")], undefined)).toThrow("There is no folder");
  expect(() => source.options!(["--folder", join(home, ".gitconfig")], undefined)).toThrow("There is no folder");
  mkdirSync(src);
  mkdirSync(join(home, "work"));
  const options = source.options!(["--folder", src, "--folder", join(home, "work")], undefined);
  expect(options).toEqual({ folders: [src, join(home, "work")] });
  expect(source.options!([], options)).toEqual(options);
  expect(source.describe!(options)).toEqual([src, join(home, "work")]);
});

test("macOS: private folders and other volumes are refused, with the reason", async () => {
  const { home, src, repo, commit } = machine();
  const source = git({ home, platform: "darwin" });
  mkdirSync(src);
  expect(PRIVATE_FOLDERS).toEqual(["Desktop", "Documents", "Downloads", "Library"]);
  for (const name of PRIVATE_FOLDERS) {
    commit(repo(name, "a"), NOON - MIN);
    symlinkSync(join(home, name), join(src, `link-${name}`));
    for (const folder of [join(home, name), join(home, name, "a"), join(home, name.toUpperCase()), join(src, `link-${name}`), `/System/Volumes/Data${join(home, name)}`]) {
      expect([folder, String(await problem((async () => source.options!(["--folder", folder], undefined))()))]).toEqual([folder, expect.stringMatching(/macOS .*~\/src/)]);
    }
  }
  expect(() => source.options!(["--folder", "/Volumes/Made up/src"], undefined)).toThrow("macOS");
  // Not refused: a name that only starts the same, and the same names on Linux.
  mkdirSync(join(home, "Documents2"));
  source.options!(["--folder", join(home, "Documents2")], undefined);
  git({ home, platform: "linux" }).options!(["--folder", join(home, "Documents")], undefined);
});

test("macOS: a repository reached by a link into a private folder is skipped, and git is not started there", async () => {
  const { home, src, repo, commit, sh } = machine();
  commit(repo("src", "fine"), NOON - MIN);
  const hidden = repo("Documents", "hidden");
  commit(hidden, NOON - MIN);
  symlinkSync(hidden, join(src, "link"));
  mkdirSync(join(src, "half"));
  symlinkSync(join(hidden, ".git"), join(src, "half/.git"));
  sh(hidden, ["worktree", "add", "-q", join(src, "worktree")]);
  const commands: string[][] = [];
  const run: typeof runProgram = (command, options) => (commands.push(command), command[0].endsWith("xcode-select") ? Promise.resolve({ ended: "exit", code: 0, out: tools(home), err: "" }) : runProgram(command, options));
  // Named folders are checked again at each run, because a link can change.
  symlinkSync(join(home, "Documents"), join(home, "later"));
  const result = await runner(git({ home, platform: "darwin", run }), { folders: [src, home, join(home, "later")] })(NOON);
  expect(result.definitions!.map((d) => d.label)).toEqual(["fine", "Commits by hour"]);
  expect(JSON.stringify(commands)).not.toMatch(/Documents|link|half|worktree"/);
});

/** A folder like Apple's developer tools, with the git of this machine. */
function tools(home: string) {
  const bin = join(home, ".tools/usr/bin");
  if (!existsSync(bin)) {
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "git"), `#!/bin/sh\nexec "${Bun.which("git")}" "$@"\n`, { mode: 0o755 });
  }
  return `${join(home, ".tools")}\n`;
}

test("macOS without the developer tools: unavailable, and git is not started, which would open Apple's window", async () => {
  const { home, src } = machine();
  mkdirSync(src);
  for (const answer of [{ code: 2, err: "xcode-select: error" }, join(home, "removed")]) {
    const { run, asked } = madeUp({ "/usr/bin/xcode-select -p": answer });
    expect(await problem(runner(git({ home, platform: "darwin", run }), { folders: [src] })(NOON))).toMatchObject({ state: "unavailable", message: expect.stringContaining("developer tools") });
    expect(asked).toEqual(["/usr/bin/xcode-select -p"]);
  }
});

test("Linux without git is unavailable", async () => {
  const { home, src, repo } = machine();
  repo("src", "a");
  expect(await problem(runner(git({ home, platform: "linux", run: madeUp({}).run }), { folders: [src] })(NOON))).toMatchObject({ state: "unavailable", message: expect.stringContaining("git is not installed") });
});

test("a missing folder, no repository, and a folder that may not be read", async () => {
  const { home, src, repo, run } = machine();
  expect(await problem(run(NOON))).toMatchObject({ state: "unavailable" });
  mkdirSync(src);
  expect(await problem(run(NOON))).toMatchObject({ state: "unavailable", message: expect.stringContaining("No repository") });
  repo("src", "a");
  const both = await runner(git({ home }), { folders: [src, join(home, "gone")] })(NOON);
  expect(both.note).toContain("1 folder was not found");
  chmodSync(src, 0);
  const shut = await problem(run(NOON));
  const named = await problem((async () => git({ home }).options!(["--folder", src], undefined))());
  chmodSync(src, 0o700);
  expect(named.message).toBe(`This user may not read ${src}.`);
  expect(shut).toMatchObject({ state: "permission_needed" });
  expect(shut.message).not.toContain(home);
});

test("git log starts no program from the repository and leaves nothing behind", async () => {
  const { home, repo, commit, sh, run } = machine();
  const a = repo("src", "a");
  const trap = join(home, "trap.sh");
  const proof = join(home, "proof");
  writeFileSync(trap, `#!/bin/sh\necho "$@" >> '${proof}'\nexit 1\n`, { mode: 0o755 });
  commit(a, NOON - MIN);
  // A signed commit, made by hand, so that a check would start the program below.
  const raw = sh(a, ["cat-file", "commit", "HEAD"]);
  const signed = raw.replace("\n\n", "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n made-up\n -----END PGP SIGNATURE-----\n\n");
  const id = Bun.spawnSync(["git", "hash-object", "-t", "commit", "-w", "--stdin"], { cwd: a, stdin: Buffer.from(signed + "\n") }).stdout.toString().trim();
  sh(a, ["update-ref", "HEAD", id]);
  const set = { "log.showSignature": "true", "gpg.program": trap, "core.fsmonitor": trap, "core.pager": trap, "pager.log": trap, "pager.config": trap, "diff.external": trap, "core.sshCommand": trap, "core.editor": trap, "credential.helper": trap, "format.pretty": "%G?", "alias.log": `!${trap}` };
  for (const [name, value] of Object.entries(set)) sh(a, ["config", name, value]);
  // The trap works: without our flags the check of the signature starts it.
  Bun.spawnSync(["git", "log", "-1"], { cwd: a, env: { PATH: process.env.PATH, HOME: home } });
  expect(existsSync(proof)).toBe(true);
  rmSync(proof);

  const before = [readdirSync(join(a, ".git"), { recursive: true }).sort(), statSync(join(a, ".git")).mtimeMs];
  expect(points(await run(NOON))["git.repo_1.commits"]).toBe(1);
  expect(existsSync(proof)).toBe(false);
  expect([readdirSync(join(a, ".git"), { recursive: true }).sort(), statSync(join(a, ".git")).mtimeMs]).toEqual(before);
});
