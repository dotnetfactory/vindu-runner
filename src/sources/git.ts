// Commits in the repositories of the folders that the owner named.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { LIMITS, type Definition, type Point } from "../protocol";
import { dayOf } from "./ai-tools";
import { realPlace, WHY_PRIVATE, type Where } from "./folders";
import { runProgram } from "./program";
import { SourceProblem, shorten, type Source } from "./source";

export { PRIVATE_FOLDERS } from "./folders"; // the board names them too

const EVERY_SEC = 900;
const DAYS = 84;
/** The account has room for 1,000 keys in all. */
const MAX_REPOS = 100;
const AT_ONCE = 4;
/** Git takes the time of a commit before the message is typed, so a commit can appear this much later. */
const LATE_SEC = 3600;
const USAGE = "vindu source on git --folder <path>";

type Options = { folders: string[] };
/** What is known about a repository, under the folder that holds its commits. It stays after the repository is gone. */
type Known = {
  /** Its number for good. */
  n: number;
  /** Counted up to here. Missing when it was not there in the last run. */
  upTo?: number;
  /** The times of the counted commits of the last LATE_SEC. A commit that is changed keeps its time. */
  seen?: number[];
};
type Memory = { repos: Record<string, Known> };
type Repo = { folder: string; store: string; name: string };

export function git({ home = homedir(), platform = process.platform, run = runProgram } = {}): Source {
  const where: Where = { home, platform };

  /**
   * Switches off what would start a program that the repository's settings name, or change the repository: signature
   * check, file watcher, pager, locks, download of missing parts. Git does not look for a repository above this folder.
   */
  const ask = (program: string, { folder }: Repo, args: string[]) =>
    run([program, "-C", folder, "-c", "log.showSignature=false", "-c", "core.fsmonitor=false", "--no-pager", ...args], {
      limitSec: 30,
      env: { HOME: home, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_CEILING_DIRECTORIES: dirname(folder) },
    });

  /** When the owner wrote each commit since then, or why there is no answer. */
  async function commits(program: string, repo: Repo, since: number): Promise<number[] | "unreadable" | "no_email"> {
    const email = await ask(program, repo, ["config", "--get", "user.email"]);
    if (email.ended === "not_started") throw new SourceProblem("unavailable", "git is not installed on this machine.");
    if (email.code === 1) return "no_email"; // git's code for a setting that is not there
    if (email.code !== 0) return "unreadable";
    // Every branch and HEAD, but not the stash, notes, and what was only fetched.
    const log = await ask(program, repo, ["log", "--exclude=refs/stash", "--exclude=refs/notes/*", "--exclude=refs/remotes/*", "--all", `--max-age=${since}`, "--fixed-strings", "--regexp-ignore-case", `--author=<${email.out.trim()}>`, "--format=%at %s"]);
    if (log.code !== 0) return "unreadable";
    // A commit that was picked onto a second branch has the same time and the same first line.
    return [...new Set(log.out.split("\n").filter(Boolean))].map((line) => Number.parseInt(line));
  }

  return {
    name: "git",
    everySec: EVERY_SEC,
    onByDefault: false,
    usage: USAGE,
    options(args, before?: Options): Options {
      const { folder } = parseArgs({ args, options: { folder: { type: "string", multiple: true } } }).values;
      if (!folder) {
        if (before) return before;
        throw new Error(`Name the folder with your repositories: ${USAGE}. For more than one, repeat --folder.`);
      }
      return {
        folders: folder.map((name) => {
          const path = resolve(name);
          let real;
          try {
            real = realPlace(path, where);
            if (real) readdirSync(real); // fails for a file, and for a folder that the runner could not read later
          } catch (error: any) {
            throw new Error(["EACCES", "EPERM"].includes(error.code) ? `This user may not read ${path}.` : `There is no folder ${path}.`);
          }
          if (!real) throw new Error(`${path} is not possible: ${WHY_PRIVATE}`);
          return path;
        }),
      };
    },
    describe: ({ folders }: Options) => folders,

    async collect({ now, slot, since, options, memory: before, signal }) {
      const program = platform === "darwin" ? await appleGit(run) : "git";
      const { repos, missing, shut } = findRepos((options as Options).folders, where);
      if (!repos.length && shut) throw new SourceProblem("permission_needed", "This user may not read a folder that you named for git.");
      if (!repos.length && missing) throw new SourceProblem("unavailable", `A folder that you named for git is not there, or macOS guards it. To name another: ${USAGE}`);
      if (!repos.length) throw new SourceProblem("unavailable", "No repository was found. The runner looks in each folder that you named and one level below it.");

      const today = new Date(now * 1000);
      const firstDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() - DAYS + 1).getTime() / 1000;
      const read: { repo: Repo; times: number[] }[] = [];
      const failed = { unreadable: new Set<string>(), no_email: new Set<string>() };
      const waiting = [...repos];
      const work = async () => {
        for (let repo; (repo = waiting.shift()) && !signal.aborted; ) {
          const times = await commits(program, repo, firstDay);
          if (typeof times === "string") failed[times].add(repo.store);
          else read.push({ repo, times: times.filter((at) => at >= firstDay && at <= now + 60) });
        }
      };
      await Promise.all(Array.from({ length: AT_ONCE }, work));
      if (signal.aborted) return {};
      if (!read.length && !failed.no_email.size) throw new SourceProblem("error", "git could not read any of the repositories.");

      const newest = (times: number[]) => times.reduce((max, at) => Math.max(max, at), 0);
      const sent = read.sort((a, b) => newest(b.times) - newest(a.times)).slice(0, MAX_REPOS);
      sent.sort((a, b) => repos.indexOf(a.repo) - repos.indexOf(b.repo));

      // A repository that is gone keeps its number. One that failed also keeps the time up to which it was counted.
      const known: Memory["repos"] = Object.fromEntries(Object.entries((before as Memory | undefined)?.repos ?? {}).map(([store, entry]) => [store, failed.unreadable.has(store) ? entry : { n: entry.n }]));
      const lastTime = (store: string) => (since === undefined ? undefined : (before as Memory | undefined)?.repos[store]);
      let last = Math.max(0, ...Object.values(known).map(({ n }) => n));

      const definitions: Definition[] = [];
      const points: Point[] = [];
      const activity: Activity[] = [];
      for (const { repo, times } of sent) {
        const { store } = repo;
        const n = known[store]?.n ?? ++last;
        const key = `git.repo_${n}.commits`;
        // Not the folder above it, because the paths of the named folders stay on this machine.
        const twice = repos.some((other) => other !== repo && other.name === repo.name) ? ` (${n})` : "";
        const name = shorten(repo.name, LIMITS.labelChars - twice.length) + twice;
        definitions.push({ key, type: "series", unit: "count", label: name, intervalSec: EVERY_SEC });
        if (times.length) activity.push(byDay(n, name, times));

        let { upTo = since ?? slot - EVERY_SEC, seen } = lastTime(store) ?? {};
        // The clock was ahead and went back. Start as in the first run, or nothing counts until that time comes again.
        if (upTo > slot) [upTo, seen] = [slot - EVERY_SEC, undefined];
        if (upTo === slot) {
          known[store] = { n, upTo, seen };
          continue;
        }
        const from = seen ? upTo - LATE_SEC : upTo;
        const counted = [...(seen ?? [])];
        const fresh = times.filter((at) => at >= from && at < slot && (counted.includes(at) ? void counted.splice(counted.indexOf(at), 1) : true));
        points.push({ key, ts: slot - EVERY_SEC, value: fresh.length });
        known[store] = { n, upTo: slot, seen: times.filter((at) => at >= slot - LATE_SEC && at < slot) };
      }
      definitions.push({ key: "git.activity", type: "latest", label: "Commits by hour", intervalSec: EVERY_SEC });

      // The oldest days go when the document would be too large.
      const dates = [...new Set(activity.flatMap((repo) => repo.dates))].sort();
      let cut = 0;
      while (Buffer.byteLength(JSON.stringify({ repos: activity })) > LIMITS.docBytes) {
        const oldest = dates[cut++];
        for (const repo of activity) if (repo.dates[0] === oldest) for (const list of [repo.dates, repo.hours, repo.commits]) list.shift();
      }

      const notes = [
        missing && `${some(missing, "folder was", "folders were")} not found, or macOS guards it.`,
        shut && `This user may not read ${some(shut, "folder", "folders")}.`,
        failed.unreadable.size && `${some(failed.unreadable.size, "repository", "repositories")} could not be read by git.`,
        failed.no_email.size && `${some(failed.no_email.size, "repository has", "repositories have")} no email address in the git settings, so your commits cannot be found there.`,
        read.length > sent.length && `Only the ${MAX_REPOS} repositories with the newest commits are sent.`,
        cut && `Only the newest ${dates.length - cut} days with commits fit into the overview.`,
      ];
      return { definitions, points, snapshots: [{ key: "git.activity", ts: now, doc: { repos: activity.filter((repo) => repo.dates.length) } }], memory: { repos: known }, note: notes.filter(Boolean).join(" ") || undefined };
    },
  };
}

const some = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;

/**
 * On the day dates[i], commits[i][j] were written in the hour hours[i][j], in local time. One entry per repository and
 * not per day: names told again for each day would fill the document long before it holds all days.
 */
type Activity = { repo: number; name: string; dates: string[]; hours: number[][]; commits: number[][] };

function byDay(repo: number, name: string, times: number[]): Activity {
  const days = new Map<string, number[]>();
  for (const at of times) {
    const hours = days.get(dayOf(at)) ?? Array<number>(24).fill(0);
    hours[new Date(at * 1000).getHours()]++;
    days.set(dayOf(at), hours);
  }
  const dates = [...days.keys()].sort();
  const counts = dates.map((date) => days.get(date)!);
  return { repo, name, dates, hours: counts.map((day) => day.flatMap((count, hour) => (count ? [hour] : []))), commits: counts.map((day) => day.filter(Boolean)) };
}

/**
 * The git of Apple's developer tools. /usr/bin/git is never started: without the tools it opens a window that offers to
 * install them. xcode-select only answers.
 */
async function appleGit(run: typeof runProgram): Promise<string> {
  const { code, out } = await run(["/usr/bin/xcode-select", "-p"]);
  const program = join(out.trim(), "usr/bin/git");
  if (code !== 0 || !existsSync(program)) throw new SourceProblem("unavailable", "Apple's developer tools are not installed. To install them, type: xcode-select --install");
  return program;
}

/** The repositories in the folders and one level below them, each once. `missing` and `shut` count folders. */
function findRepos(folders: string[], where: Where) {
  const repos = new Map<string, Repo>();
  let missing = 0;
  let shut = 0;
  for (const named of folders) {
    let below: string[];
    let folder;
    try {
      folder = realPlace(named, where);
      if (!folder) {
        missing++;
        continue;
      }
      below = readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() || entry.isSymbolicLink() ? [entry.name] : []));
    } catch (error: any) {
      if (error.code === "EACCES" || error.code === "EPERM") shut++;
      else missing++;
      continue;
    }
    for (const path of [folder, ...below.sort().filter((name) => name !== ".git").map((name) => join(folder, name))]) {
      const repo = repoAt(path, where);
      if (repo && !repos.has(repo.store)) repos.set(repo.store, repo);
    }
  }
  return { repos: [...repos.values()], missing, shut };
}

/** Follows the links that git would follow, so none leads into a guarded folder. */
function repoAt(path: string, where: Where): Repo | undefined {
  try {
    const folder = realPlace(path, where);
    if (!folder) return undefined;
    let store = realPlace(join(folder, ".git"), where);
    if (!store) return undefined;
    // A second worktree and a submodule have a file that names the real place.
    if (statSync(store).isFile()) store = realPlace(resolve(folder, /^gitdir: (.+)$/m.exec(readFileSync(store, "utf8"))?.[1] ?? "gone"), where);
    if (!store) return undefined;
    const common = join(store, "commondir");
    if (existsSync(common)) store = realPlace(resolve(store, readFileSync(common, "utf8").trim()), where);
    if (!store) return undefined;
    return { folder, store, name: basename(store) === ".git" ? basename(dirname(store)) : basename(store, ".git") };
  } catch {
    return undefined; // no repository
  }
}
