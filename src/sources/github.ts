// Open pull requests, open issues, both by day, and the newest workflow runs, through the sign-in of GitHub's own program "gh".
import { parseArgs } from "node:util";
import type { Definition, FIELD_VALUES } from "../protocol";
import { dayOf } from "./ai-tools";
import { runProgram } from "./program";
import { SourceProblem, shorten, type Source } from "./source";

const EVERY_SEC = 900;
const REPOS = 20;
const AT_ONCE = 4;
const PAGE = 100;
/** GitHub takes 5 words OR and 256 characters, and people report that it counts more characters than there are. */
const SEARCH_OWNERS = 6;
const SEARCH_CHARS = 200;
const DAYS = 30;
/** Searches in one question to GraphQL. GitHub gives up after 10 seconds, and 20 take about 3. */
const SEARCHES_AT_ONCE = 20;
const USAGE = "vindu source on github";

const definitions: Definition[] = [
  { key: "github.open_prs", type: "series", unit: "count", label: "Open pull requests", intervalSec: EVERY_SEC },
  { key: "github.open_issues", type: "series", unit: "count", label: "Open issues", intervalSec: EVERY_SEC },
  { key: "github.runs", type: "latest", label: "Newest workflow runs", intervalSec: EVERY_SEC },
  { key: "github.by_day", type: "latest", label: "Pull requests and issues by day", intervalSec: EVERY_SEC },
];

/** What is counted by day, and the words of GitHub's search for it. */
const BY_DAY = { prs_opened: "is:pr created", prs_merged: "is:pr merged", issues_opened: "is:issue created", issues_closed: "is:issue closed" };
type Counts = Record<keyof typeof BY_DAY, number>;
/** The days before yesterday, by their range of time, and the owners they were counted for. Today and yesterday still change. */
type Memory = { whose: string; counted: Record<string, Counts> };

type Options = { gh: string };
type RunItem = { name: string; workflow: string; state: (typeof FIELD_VALUES)["github.runs items[].state"][number]; started_at: number };

const unexpected = () => new SourceProblem("error", "GitHub gave an answer that the runner does not understand. The next try is in 15 minutes.");
const tooMany = () => new SourceProblem("error", "GitHub got too many calls from this account. The next try is in 15 minutes.");
const refused = () => new SourceProblem("permission_needed", "GitHub refused the sign-in of gh, or it lacks a permission. Type: gh auth login");

export function github({ run = runProgram, which = Bun.which as (name: string) => string | null } = {}): Source {
  return {
    name: "github",
    everySec: EVERY_SEC,
    onByDefault: false,
    usage: USAGE,
    // The service has a very short search path, so the place of gh is looked up here, where the owner types.
    options(args): Options {
      parseArgs({ args, options: {} });
      const gh = which("gh");
      if (!gh) throw new Error(`gh is not installed. Get it from https://cli.github.com, type gh auth login, and then ${USAGE}.`);
      return { gh };
    },
    describe: ({ gh }: Options) => [`Uses ${gh}`],

    async collect({ now, options, memory: before, signal }) {
      const { gh } = options as Options;
      let hidden = false;

      /** Status 200, or 403, 404 and 451 when `may` allows them. Everything else is thrown. `query` is for GraphQL, which takes nothing but POST. */
      async function ask(path: string, may = false, query?: string): Promise<{ status: number; body?: any }> {
        const { ended, code, out } = await run([gh, "api", "--include", "--method", query ? "POST" : "GET", "--hostname", "github.com", path, ...(query ? ["-f", `query=${query}`] : [])], {
          limitSec: 30,
          signal,
          env: { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_TELEMETRY: "false" },
        });
        if (ended === "not_started") throw new SourceProblem("unavailable", `gh is not at the place where it was. Type: ${USAGE}`);
        if (code === 4) throw new SourceProblem("permission_needed", "gh is not signed in. Type: gh auth login");
        const end = out.indexOf("\r\n\r\n");
        const head = out.slice(0, end);
        const status = Number(/^HTTP\/\S+ (\d{3})/.exec(head)?.[1]);
        if (ended !== "exit" || !status) throw new SourceProblem("error", "GitHub could not be reached. The next try is in 15 minutes.");
        if (/^x-github-sso: *partial-results/im.test(head)) hidden = true;
        if (status === 429 || (status === 403 && /^(retry-after:|x-ratelimit-remaining: *0\s*$)/im.test(head))) throw tooMany();
        if (may && [403, 404, 451].includes(status)) return { status };
        if (status === 401 || status === 403) throw refused();
        try {
          if (status === 200) return { status, body: JSON.parse(out.slice(end)) };
        } catch {}
        throw unexpected();
      }

      /** A list, page by page, up to its end or until there is enough. */
      async function list(path: string, enough = (_: any[]) => false): Promise<any[]> {
        const all: any[] = [];
        for (let page = 1; ; page++) {
          const { body } = await ask(`${path}per_page=${PAGE}&page=${page}`);
          if (!Array.isArray(body)) throw unexpected();
          all.push(...body);
          if (body.length < PAGE || enough(all)) return all;
        }
      }

      async function count(what: string, owners: string[]) {
        let sum = 0;
        for (const group of groups(what, owners)) {
          const { body } = await ask(`search/issues?advanced_search=true&per_page=1&q=${encodeURIComponent(group)}`);
          // GitHub marks a search that it did not finish.
          if (body?.incomplete_results !== false || !Number.isInteger(body.total_count)) throw unexpected();
          sum += body.total_count;
        }
        return sum;
      }

      /** Fills `counted` as far as it gets, so a run that fails here leaves less to the next one. */
      async function countDays(days: Day[], owners: string[], counted: Memory["counted"]) {
        // One of the days that are known, in turn, because a closed issue can be opened again.
        const turn = Math.floor(now / EVERY_SEC) % DAYS;
        const searches = days
          .filter(({ range }, i) => i === turn || !counted[range])
          .flatMap(({ range }) => Object.entries(BY_DAY).flatMap(([name, what]) => groups(`${what}:${range}`, owners).map((search) => ({ range, name: name as keyof Counts, search }))));
        const fresh: Memory["counted"] = {};
        for (let at = 0; at < searches.length; at += SEARCHES_AT_ONCE) {
          const part = searches.slice(at, at + SEARCHES_AT_ONCE);
          // Not the type ISSUE: it answers 0 to a search with brackets, without an error.
          const { body } = await ask("graphql", false, `query { ${part.map(({ search }, i) => `s${i}: search(type: ISSUE_ADVANCED, first: 0, query: ${JSON.stringify(search)}) { issueCount }`).join(" ")} }`);
          if (Array.isArray(body?.errors)) throw body.errors.some((error: any) => String(error?.type).startsWith("RATE_LIMIT")) ? tooMany() : unexpected();
          for (const [i, { range, name }] of part.entries()) {
            const found = body?.data?.[`s${i}`]?.issueCount;
            if (!Number.isInteger(found)) throw unexpected();
            fresh[range] ??= { prs_opened: 0, prs_merged: 0, issues_opened: 0, issues_closed: 0 };
            fresh[range][name] += found;
          }
          // All but a day whose other searches are in the next question
          for (const { range } of part) if (searches[at + SEARCHES_AT_ONCE]?.range !== range) counted[range] = fresh[range];
        }
      }

      const { login } = (await ask("user")).body ?? {};
      const orgs = (await list("user/orgs?")).map((org) => org?.login);
      if (![login, ...orgs].every((name) => typeof name === "string" && /^[\w-]+$/.test(name))) throw unexpected();
      const owners = [`user:${login}`, ...orgs.map((name) => `org:${name}`)];
      const pulls = await count("is:pr is:open archived:false", owners);
      const issues = await count("is:issue is:open archived:false", owners);

      const active = (repos: any[]) => repos.filter((repo) => repo?.archived === false);
      const repos = active(await list("user/repos?sort=pushed&", (all) => active(all).length >= REPOS)).slice(0, REPOS);
      const items: RunItem[] = [];
      let unread = 0;
      const waiting = [...repos];
      const work = async () => {
        for (let repo; (repo = waiting.shift()); ) {
          const { status, body } = await ask(`repos/${repo.full_name}/actions/runs?per_page=1`, true);
          if (status !== 200) unread++;
          else if (!Array.isArray(body?.workflow_runs)) throw unexpected();
          else if (body.workflow_runs[0]) items.push(item(repo.full_name, body.workflow_runs[0]));
        }
      };
      await Promise.all(Array.from({ length: AT_ONCE }, work));
      items.sort((a, b) => b.started_at - a.started_at);

      const days = lastDays(now);
      const old = before as Memory | undefined;
      const whose = owners.join(" ");
      const counted = { ...(old?.whose === whose && old.counted) };
      const stopped = await countDays(days, owners, counted).then(
        () => undefined,
        (error) => {
          if (error instanceof SourceProblem) return error;
          throw error;
        },
      );

      const notes = [
        hidden && "An organization asks for single sign-on, so it is not counted. To count it, allow gh there: gh auth refresh",
        unread && unread < repos.length && `The workflow runs of ${unread} ${unread === 1 ? "repository" : "repositories"} could not be read.`,
      ];
      return {
        definitions,
        points: [
          { key: "github.open_prs", ts: now, value: pulls },
          { key: "github.open_issues", ts: now, value: issues },
        ],
        snapshots: [{ key: "github.runs", ts: now, doc: { items } }, ...(stopped ? [] : [{ key: "github.by_day", ts: now, doc: { days: days.map(({ date, range }) => ({ date, ...counted[range] })) } }])],
        memory: { whose, counted: Object.fromEntries(days.slice(0, -2).flatMap(({ range }) => (counted[range] ? [[range, counted[range]]] : []))) } satisfies Memory,
        note: notes.filter(Boolean).join(" ") || undefined,
        problem: stopped ?? (repos.length > 0 && unread === repos.length ? new SourceProblem("permission_needed", "The sign-in of gh may not read workflow runs. Type: gh auth login") : undefined),
      };
    },
  };
}

type Day = { date: string; range: string };

/** Today and the days before it on the clock of this machine, oldest first. GitHub counts both ends of a range. */
function lastDays(now: number): Day[] {
  const today = new Date(now * 1000);
  const start = (i: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - DAYS + 1 + i).getTime() / 1000;
  const text = (at: number) => new Date(at * 1000).toISOString().replace(".000", "");
  return Array.from({ length: DAYS }, (_, i) => ({ date: dayOf(start(i)), range: `${text(start(i))}..${text(start(i + 1) - 1)}` }));
}

/** The searches for all owners, each short enough for GitHub. */
function groups(what: string, owners: string[]): string[] {
  const text = (group: string[]) => `${what} ${group.length > 1 ? `(${group.join(" OR ")})` : group[0]}`;
  const all: string[][] = [[]];
  for (const owner of owners) {
    const last = all.at(-1)!;
    if (last.length && (last.length === SEARCH_OWNERS || text([...last, owner]).length > SEARCH_CHARS)) all.push([owner]);
    else last.push(owner);
  }
  return all.map(text);
}

function item(name: string, run: any): RunItem {
  const started_at = Math.floor(Date.parse(run.run_started_at ?? run.created_at) / 1000);
  if (Number.isNaN(started_at)) throw unexpected();
  const state = run.status !== "completed" ? "running" : run.conclusion === "success" ? "passed" : ["failure", "timed_out", "startup_failure"].includes(run.conclusion) ? "failed" : "other";
  return { name, workflow: shorten(String(run.name ?? "")), state, started_at };
}
