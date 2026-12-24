// Open pull requests, open issues and the newest workflow runs, through the sign-in of GitHub's own program "gh".
import { parseArgs } from "node:util";
import type { Definition } from "../protocol";
import { runProgram } from "./program";
import { SourceProblem, shorten, type Source } from "./source";

const EVERY_SEC = 900;
const REPOS = 20;
const AT_ONCE = 4;
const PAGE = 100;
/** GitHub takes 5 words OR and 256 characters, and people report that it counts more characters than there are. */
const SEARCH_OWNERS = 6;
const SEARCH_CHARS = 200;
const USAGE = "vindu source on github";

const definitions: Definition[] = [
  { key: "github.open_prs", type: "series", unit: "count", label: "Open pull requests", intervalSec: EVERY_SEC },
  { key: "github.open_issues", type: "series", unit: "count", label: "Open issues", intervalSec: EVERY_SEC },
  { key: "github.runs", type: "latest", label: "Newest workflow runs", intervalSec: EVERY_SEC },
];

type Options = { gh: string };
type RunItem = { name: string; workflow: string; state: "running" | "passed" | "failed" | "other"; started_at: number };

const unexpected = () => new SourceProblem("error", "GitHub gave an answer that the runner does not understand. The next try is in 15 minutes.");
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

    async collect({ now, options, signal }) {
      const { gh } = options as Options;
      let hidden = false;

      /** Status 200, or 403, 404 and 451 when `may` allows them. Everything else is thrown. */
      async function ask(path: string, may = false): Promise<{ status: number; body?: any }> {
        const { ended, code, out } = await run([gh, "api", "--include", "--method", "GET", "--hostname", "github.com", path], {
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
        if (status === 429 || (status === 403 && /^(retry-after:|x-ratelimit-remaining: *0\s*$)/im.test(head))) throw new SourceProblem("error", "GitHub got too many calls from this account. The next try is in 15 minutes.");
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

      const { login } = (await ask("user")).body ?? {};
      const orgs = (await list("user/orgs?")).map((org) => org?.login);
      if (![login, ...orgs].every((name) => typeof name === "string" && /^[\w-]+$/.test(name))) throw unexpected();
      const owners = [`user:${login}`, ...orgs.map((name) => `org:${name}`)];
      const pulls = await count("is:pr", owners);
      const issues = await count("is:issue", owners);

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
        snapshots: [{ key: "github.runs", ts: now, doc: { items } }],
        note: notes.filter(Boolean).join(" ") || undefined,
        problem: repos.length > 0 && unread === repos.length ? new SourceProblem("permission_needed", "The sign-in of gh may not read workflow runs. Type: gh auth login") : undefined,
      };
    },
  };
}

/** The searches for all owners, each short enough for GitHub. */
function groups(what: string, owners: string[]): string[] {
  const text = (group: string[]) => `${what} is:open archived:false ${group.length > 1 ? `(${group.join(" OR ")})` : group[0]}`;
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
