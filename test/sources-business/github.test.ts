import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Output } from "../../src/sources/program";
import { github } from "../../src/sources/github";
import { newHome } from "../core/helpers";
import { DAY, doc, MIN, NOON, points, runner } from "../sources-local/helpers";
import { at as time, inZone } from "../sources-personal/helpers";
import { expectListed, problem, provider, type Call } from "./helpers";

setDefaultTimeout(30_000);

const GH = "/made-up/bin/gh";
const QUARTER = 15 * MIN;
type Repo = { full_name: string; archived: boolean; runs?: object[] };
/** Something that happened in GitHub, in the words of its search. `where` is an owner as the search names it. */
type Event = { what: "is:pr created" | "is:pr merged" | "is:issue created" | "is:issue closed"; at: number; where?: string };
const run = (at: number, more = {}) => ({ name: "Tests", status: "completed", conclusion: "success", run_started_at: new Date(at * 1000).toISOString(), ...more });

/** GitHub with made-up repositories, and a gh that prints what the real one prints. */
function machine({ orgs = [] as string[], prs = 0, issues = 0, repos = [] as Repo[], events = [] as Event[] } = {}) {
  const github_ = { orgs, prs, issues, repos, events };
  let special: (call: Call) => Response | undefined = () => undefined;
  const { fetch, calls, stop } = provider(["https://api.github.com"], (call) => {
    const { pathname, searchParams: q } = call.url;
    const page = <T>(list: T[]) => list.slice((Number(q.get("page") ?? 1) - 1) * Number(q.get("per_page") ?? 30)).slice(0, Number(q.get("per_page") ?? 30));
    const answer = special(call);
    if (answer) return answer;
    if (pathname === "/user") return { login: "made-up" };
    if (pathname === "/user/orgs") return page(github_.orgs.map((login) => ({ login })));
    if (pathname === "/user/repos") return page(github_.repos);
    if (pathname === "/search/issues") return { total_count: q.get("q")!.startsWith("is:pr") ? github_.prs : github_.issues, incomplete_results: false, items: [] };
    if (pathname === "/graphql") return { data: Object.fromEntries(asked(call).map(({ name, search }) => [name, { issueCount: github_.events.filter((event) => finds(search, event)).length }])) };
    const repo = github_.repos.find((r) => pathname === `/repos/${r.full_name}/actions/runs`);
    return repo ? { total_count: repo.runs?.length ?? 0, workflow_runs: (repo.runs ?? []).slice(0, Number(q.get("per_page"))) } : Response.json({ message: "Not Found" }, { status: 404 });
  });
  const commands: string[][] = [];
  const gh = async (command: string[]): Promise<Output> => {
    commands.push(command);
    const at = command.indexOf("-f");
    const body = at > 0 ? JSON.stringify({ query: command[at + 1].replace(/^query=/, "") }) : undefined;
    const response = await fetch(`https://api.github.com/${command.at(at > 0 ? at - 1 : -1)}`, { method: command[command.indexOf("--method") + 1], body });
    const head = [`HTTP/2.0 ${response.status} ${response.statusText}`, ...[...response.headers].map(([name, value]) => `${name}: ${value}\r`), "\r\n"].join("\n");
    return { ended: "exit", code: response.ok ? 0 : 1, out: head + (await response.text()), err: response.ok ? "" : `gh: secret words (HTTP ${response.status})\n` };
  };
  return { github: github_, calls, commands, stop, answer: (f: typeof special) => void (special = f), collect: runner(github({ run: gh }), { gh: GH }) };
}
/** The searches in one question to GraphQL. In the type ISSUE, GitHub answers 0 to brackets, without an error. */
const asked = ({ body }: Call) => [...body.query.matchAll(/(\w+): search\(type: ISSUE_ADVANCED, first: 0, query: ("[^"]+")\) \{ issueCount \}/g)].map(([, name, text]) => ({ name, search: JSON.parse(text) as string }));
/** As GitHub does: both ends of the range belong to it. */
function finds(search: string, { what, at, where = "user:made-up" }: Event) {
  const [, kind, from, to, owners] = /^(is:\w+ \w+):(\S+)\.\.(\S+) (.+)$/.exec(search)!;
  return kind === what && at >= Date.parse(from) / 1000 && at <= Date.parse(to) / 1000 && owners.match(/(user|org):[\w-]+/g)!.includes(where);
}
const questions = (calls: Call[]) => calls.filter((c) => c.url.pathname === "/graphql").map(asked);
const daysAsked = (calls: Call[]) => new Set(questions(calls).flat().map(({ search }) => /:(\S+)\.\./.exec(search)![1])).size;
const searches = (calls: Call[]) => calls.filter((c) => c.url.pathname === "/search/issues").map((c) => c.url.searchParams.get("q")!);

test("open pull requests, open issues and the newest run of each repository, only with calls on the list", async () => {
  const { collect, calls, commands } = machine({
    orgs: ["shop-org"],
    prs: 7,
    issues: 31,
    repos: [
      { full_name: "made-up/shop", archived: false, runs: [run(NOON - 5 * MIN, { conclusion: "failure" }), run(NOON - 60 * MIN)] },
      { full_name: "made-up/old", archived: true, runs: [run(NOON - MIN)] },
      { full_name: "shop-org/site", archived: false, runs: [run(NOON - 2 * MIN, { name: "Deploy", status: "in_progress", conclusion: null })] },
      { full_name: "made-up/api", archived: false, runs: [run(NOON - 9 * MIN)] },
      { full_name: "made-up/stopped", archived: false, runs: [run(NOON - 12 * MIN, { conclusion: "cancelled" })] },
      { full_name: "made-up/notes", archived: false },
    ],
  });
  const sent = await collect(NOON);
  expect(sent.definitions).toEqual([
    { key: "github.open_prs", type: "series", unit: "count", label: "Open pull requests", intervalSec: 900 },
    { key: "github.open_issues", type: "series", unit: "count", label: "Open issues", intervalSec: 900 },
    { key: "github.runs", type: "latest", label: "Newest workflow runs", intervalSec: 900 },
    { key: "github.by_day", type: "latest", label: "Pull requests and issues by day", intervalSec: 900 },
  ]);
  expect(sent.points).toEqual([
    { key: "github.open_prs", ts: NOON, value: 7 },
    { key: "github.open_issues", ts: NOON, value: 31 },
  ]);
  expect(doc(sent, "github.runs")).toEqual({
    items: [
      { name: "shop-org/site", workflow: "Deploy", state: "running", started_at: NOON - 2 * MIN },
      { name: "made-up/shop", workflow: "Tests", state: "failed", started_at: NOON - 5 * MIN },
      { name: "made-up/api", workflow: "Tests", state: "passed", started_at: NOON - 9 * MIN },
      { name: "made-up/stopped", workflow: "Tests", state: "other", started_at: NOON - 12 * MIN },
    ],
  });
  expect(searches(calls).sort()).toEqual(["is:issue is:open archived:false (user:made-up OR org:shop-org)", "is:pr is:open archived:false (user:made-up OR org:shop-org)"]);
  expectListed("GitHub", calls);
  for (const command of commands) {
    const isQuestion = command[7] === "graphql";
    expect(command.slice(0, 7)).toEqual([GH, "api", "--include", "--method", isQuestion ? "POST" : "GET", "--hostname", "github.com"]);
    expect(command.length).toBe(isQuestion ? 10 : 8);
    // A question that only reads
    if (isQuestion) expect(command[9]).toStartWith("query=query {");
  }
});

/** 30 days that end with this one, all 0 but those in `more`. */
const month = (last: number, more: Record<string, object> = {}) =>
  Array.from({ length: 30 }, (_, i) => {
    const date = new Date((last - (29 - i) * DAY) * 1000).toISOString().slice(0, 10);
    return { date, prs_opened: 0, prs_merged: 0, issues_opened: 0, issues_closed: 0, ...more[date] };
  });

test("the last 30 days from the first run on, with a few questions and no more searches than before", async () => {
  const midnight = Date.UTC(2026, 11, 23) / 1000;
  const { collect, calls } = machine({
    orgs: ["shop-org"],
    events: [
      { what: "is:pr created", at: midnight - 1 }, // the last second of a day
      { what: "is:pr created", at: midnight, where: "org:shop-org" }, // the first of the next one
      { what: "is:pr created", at: NOON },
      { what: "is:pr merged", at: NOON, where: "org:shop-org" },
      { what: "is:pr merged", at: NOON, where: "org:somebody-else" },
      { what: "is:issue created", at: midnight - 29 * DAY },
      { what: "is:issue created", at: midnight - 29 * DAY - 1 }, // too old
      { what: "is:issue closed", at: midnight - 10 * DAY },
    ],
  });
  expect(doc(await collect(NOON), "github.by_day")).toEqual({
    days: month(NOON, { "2026-12-23": { prs_opened: 2, prs_merged: 1 }, "2026-12-22": { prs_opened: 1 }, "2026-12-13": { issues_closed: 1 }, "2026-11-24": { issues_opened: 1 } }),
  });
  expect(questions(calls).map((question) => question.length)).toEqual(Array(6).fill(20));
  expect(searches(calls)).toHaveLength(2);
});

test("a day is one of this machine's clock, also when the clock changes", async () => {
  inZone("America/New_York");
  // On Nov 1, 2026 the day has 25 hours
  const { collect } = machine({ events: ["2026-11-01T00:00:00-04:00", "2026-11-01T23:59:59-05:00", "2026-11-02T00:00:00-05:00", "2026-11-03T22:00:00-05:00"].map((text) => ({ what: "is:pr merged", at: time(text) })) });
  const { days } = doc(await collect(time("2026-11-03T23:00:00-05:00")), "github.by_day");
  expect(days).toHaveLength(30);
  expect(days.slice(-4).map((day: any) => [day.date, day.prs_merged])).toEqual([["2026-10-31", 0], ["2026-11-01", 2], ["2026-11-02", 1], ["2026-11-03", 1]]);
});

test("later runs ask one question: today, yesterday and one older day in turn", async () => {
  const { collect, calls, github } = machine({ events: [{ what: "is:issue closed", at: NOON - 9 * DAY }] });
  const later = async (now: number) => {
    calls.length = 0;
    return doc(await collect(now), "github.by_day").days;
  };
  await later(NOON);
  github.events.push({ what: "is:pr merged", at: NOON + MIN }, { what: "is:pr created", at: NOON - DAY });
  expect(await later(NOON + QUARTER)).toEqual(month(NOON, { "2026-12-23": { prs_merged: 1 }, "2026-12-22": { prs_opened: 1 }, "2026-12-14": { issues_closed: 1 } }));
  expect(questions(calls)).toHaveLength(1);
  expect(daysAsked(calls)).toBeLessThanOrEqual(3);

  // The issue was opened again, so GitHub no longer finds that it was closed. Within 30 runs the day is right.
  github.events.shift();
  let days;
  for (let i = 2; i < 32; i++) {
    days = await later(NOON + i * QUARTER);
    expect(questions(calls)).toHaveLength(1);
  }
  expect(days).toEqual(month(NOON, { "2026-12-23": { prs_merged: 1 }, "2026-12-22": { prs_opened: 1 } }));

  // The next day, and after a week without this machine
  expect(await later(NOON + DAY)).toEqual(month(NOON + DAY, { "2026-12-23": { prs_merged: 1 }, "2026-12-22": { prs_opened: 1 } }));
  expect(questions(calls)).toHaveLength(1);
  await later(NOON + 8 * DAY);
  expect(daysAsked(calls)).toBeOneOf([9, 10]);

  // A new organization brings its own past
  github.orgs.push("shop-org");
  await later(NOON + 8 * DAY + QUARTER);
  expect(daysAsked(calls)).toBe(30);
});

test("a day that was still running when the machine went to sleep is counted again after it", async () => {
  const { collect, github } = machine();
  await collect(NOON);
  github.events.push({ what: "is:pr merged", at: NOON + 3 * MIN });
  expect(doc(await collect(NOON + 3 * DAY), "github.by_day")).toEqual({ days: month(NOON + 3 * DAY, { "2026-12-23": { prs_merged: 1 } }) });
});

test("when the days cannot be counted the rest is sent, and the next run goes on where this one stopped", async () => {
  const { collect, calls, answer } = machine({ orgs: Array.from({ length: 20 }, (_, i) => `o${i}`), prs: 5, events: [{ what: "is:pr merged", at: NOON - 20 * DAY, where: "org:o19" }] });
  const state = async (now: number) => {
    const sent = await collect(now);
    expect(points(sent)["github.open_prs"]).toBeGreaterThan(0);
    return { days: doc(sent, "github.by_day")?.days, problem: sent.problem && { state: sent.problem.state, text: sent.problem.message } };
  };
  answer(({ url }) => (url.pathname === "/graphql" && questions(calls).length > 10 ? Response.json({ errors: [{ type: "RATE_LIMITED", message: "secret words" }] }) : undefined));
  expect(await state(NOON)).toEqual({ days: undefined, problem: { state: "error", text: expect.stringContaining("too many calls") } });
  calls.length = 0;
  answer(() => undefined);
  const { days, problem } = await state(NOON + QUARTER);
  expect(problem).toBeUndefined();
  expect(days).toEqual(month(NOON, { "2026-12-03": { prs_merged: 1 } }));
  expect(daysAsked(calls)).toBeLessThan(20);

  // The page of a busy GitHub, an answer without a number, and one that was refused: never the numbers of an earlier run
  for (const [bad, text] of [
    [() => new Response("<html>", { status: 502 }), "does not understand"],
    [() => Response.json({ data: { s0: { issueCount: 3 } }, errors: [{ type: "SERVICE_UNAVAILABLE" }] }), "does not understand"],
    [() => Response.json({}, { status: 403, headers: { "retry-after": "60" } }), "too many calls"],
    [() => Response.json({}, { status: 403 }), "gh auth login"],
  ] as const) {
    answer(({ url }) => (url.pathname === "/graphql" ? bad() : undefined));
    expect(await state(NOON + 2 * QUARTER)).toEqual({ days: undefined, problem: { state: expect.any(String), text: expect.stringContaining(text) } });
  }
});

test("many organizations: all pages of the list are read, and the searches are split and added up", async () => {
  const orgs = Array.from({ length: 101 }, (_, i) => `a-rather-long-name-for-an-org-${i}`);
  const { collect, calls, github } = machine({ orgs });
  await collect(NOON);
  const all = [...searches(calls), ...questions(calls).flat().map(({ search }) => search)];
  expect(all.every((q) => q.length <= 256 && q.split(" OR ").length <= 6)).toBe(true);
  const pulls = searches(calls).filter((q) => q.startsWith("is:pr"));
  expect(pulls.flatMap((q) => [...q.matchAll(/(?:user|org):([\w-]+)/g)].map((m) => m[1])).sort()).toEqual(["made-up", ...orgs].sort());
  github.prs = 2;
  expect(points(await collect(NOON + 15 * MIN))["github.open_prs"]).toBe(2 * pulls.length);
});

test("only the 20 repositories with the latest pushes are asked for runs", async () => {
  const repos = Array.from({ length: 130 }, (_, i) => ({ full_name: `made-up/r${i}`, archived: i < 105, runs: [run(NOON - i)] }));
  const { collect, calls } = machine({ repos });
  const { items } = doc(await collect(NOON), "github.runs");
  expect(items.map((i: any) => i.name)).toEqual(repos.slice(105, 125).map((r) => r.full_name));
  const lists = calls.filter((c) => c.url.pathname === "/user/repos");
  expect(lists.map((c) => c.url.searchParams.get("page"))).toEqual(["1", "2"]);
  expect(lists[0].url.search).toContain("sort=pushed");
});

test("an account without repositories sends zeros and an empty list", async () => {
  const sent = await machine().collect(NOON);
  expect(points(sent)).toEqual({ "github.open_prs": 0, "github.open_issues": 0 });
  expect(doc(sent, "github.runs")).toEqual({ items: [] });
  expect(doc(sent, "github.by_day")).toEqual({ days: month(NOON) });
  expect(sent.note).toBeUndefined();
});

test("no sign-in, or a refused one", async () => {
  const signedOut = runner(github({ run: async () => ({ ended: "exit", code: 4, out: "", err: "To get started with GitHub CLI, please run:  gh auth login\n" }) }), { gh: GH });
  expect(await problem(signedOut(NOON))).toEqual({ state: "permission_needed", text: expect.stringContaining("gh auth login") });
  const { collect, answer } = machine();
  answer(() => Response.json({ message: "Bad credentials for secret-name" }, { status: 401 }));
  const refused = await problem(collect(NOON));
  expect(refused).toEqual({ state: "permission_needed", text: expect.stringContaining("gh auth login") });
  expect(refused.text).not.toContain("secret");
  answer(({ url }) => (url.pathname === "/user/orgs" ? Response.json({ message: "Resource not accessible" }, { status: 403 }) : undefined));
  expect((await problem(collect(NOON))).state).toBe("permission_needed");
});

test("a rate limit is an error, not a missing permission", async () => {
  const { collect, answer } = machine();
  for (const [status, headers] of [[403, { "x-ratelimit-remaining": "0" }], [403, { "retry-after": "60" }], [429, {}]] as const) {
    answer(({ url }) => (url.pathname === "/search/issues" ? Response.json({ message: "slow down" }, { status, headers }) : undefined));
    expect(await problem(collect(NOON))).toEqual({ state: "error", text: expect.stringContaining("too many") });
  }
});

test("a broken, half or missing answer is never sent as a number", async () => {
  const broken = async (path: string, answerWith: () => Response, page?: string) => {
    const { collect, answer } = machine({ orgs: Array.from({ length: 101 }, (_, i) => `o${i}`), prs: 5, repos: [{ full_name: "made-up/shop", archived: false }] });
    answer(({ url }) => (url.pathname === path && (!page || url.searchParams.get("page") === page) ? answerWith() : undefined));
    return (await problem(collect(NOON))).state;
  };
  expect(await broken("/user/orgs", () => new Response("oops", { status: 502 }), "2")).toBe("error");
  expect(await broken("/user/orgs", () => new Response('[{"login":'))).toBe("error");
  expect(await broken("/user", () => Response.json({}))).toBe("error");
  expect(await broken("/user/repos", () => Response.json({ message: "?" }))).toBe("error");
  expect(await broken("/search/issues", () => Response.json({ total_count: 3, incomplete_results: true, items: [] }))).toBe("error");
  expect(await broken("/search/issues", () => Response.json({ incomplete_results: false }))).toBe("error");
  expect(await broken("/repos/made-up/shop/actions/runs", () => new Response("", { status: 500 }))).toBe("error");
  expect(await broken("/repos/made-up/shop/actions/runs", () => Response.json({}))).toBe("error");
});

test("gh that is gone, hangs or has no network", async () => {
  const say = async (output: Partial<Output>) => problem(runner(github({ run: async () => ({ ended: "exit", code: 1, out: "", err: "error connecting to secret.example.com\n", ...output }) }), { gh: GH })(NOON));
  expect(await say({ ended: "not_started", code: null })).toEqual({ state: "unavailable", text: expect.stringContaining("vindu source on github") });
  for (const output of [{}, { ended: "time", code: null } as const]) expect(await say(output)).toEqual({ state: "error", text: expect.stringContaining("could not be reached") });
});

test("what the sign-in may not see is said, and the rest is sent", async () => {
  const { collect, answer } = machine({ prs: 4, repos: ["a", "b"].map((name) => ({ full_name: `made-up/${name}`, archived: false, runs: [run(NOON - MIN)] })) });
  answer(({ url }) => (url.pathname === "/user/orgs" ? Response.json([], { headers: { "X-GitHub-SSO": "partial-results; organizations=1,2" } }) : url.pathname.startsWith("/repos/made-up/a/") ? Response.json({}, { status: 403 }) : undefined));
  const sent = await collect(NOON);
  expect(points(sent)["github.open_prs"]).toBe(4);
  expect(doc(sent, "github.runs").items.map((i: any) => i.name)).toEqual(["made-up/b"]);
  expect(sent.note).toContain("single sign-on");
  expect(sent.note).toContain("1 repository");
  expect(sent.problem).toBeUndefined();

  answer(({ url }) => (url.pathname.startsWith("/repos/") ? Response.json({}, { status: 403 }) : undefined));
  const none = await collect(NOON + 15 * MIN);
  expect(points(none)["github.open_prs"]).toBe(4);
  expect(none.problem?.state).toBe("permission_needed");
});

test("turning it on saves the full path of gh, and turning it on again looks again", () => {
  let path: string | null = GH;
  const source = github({ which: () => path });
  expect(source.options!([], undefined)).toEqual({ gh: GH });
  expect(source.describe!({ gh: GH })).toEqual([`Uses ${GH}`]);
  path = "/other/gh";
  expect(source.options!([], { gh: GH })).toEqual({ gh: "/other/gh" });
  path = null;
  expect(() => source.options!([], { gh: GH })).toThrow("https://cli.github.com");
  expect(() => source.options!(["--key", "x"], undefined)).toThrow();
  expect(source.onByDefault).toBe(false);
});

test("a real program is started by its full path, without a question, a report about its use or an update check", async () => {
  const home = newHome();
  const gh = join(home, "gh");
  writeFileSync(gh, `#!/bin/sh\n[ "$GH_PROMPT_DISABLED$GH_NO_UPDATE_NOTIFIER$GH_TELEMETRY" = 11false ] || exit 4\nprintf 'HTTP/2.0 200 OK\\nContent-Type: application/json\\r\\n\\r\\n'\ncase "$*" in *user/orgs*|*user/repos*) echo '[]';; *search*) echo '{"total_count":3,"incomplete_results":false}';; *) echo '{"login":"made-up"}';; esac\n`);
  chmodSync(gh, 0o755);
  expect(points(await runner(github(), { gh })(NOON))).toEqual({ "github.open_prs": 3, "github.open_issues": 3 });
});

test("a long workflow name is not cut within an emoji", async () => {
  const { collect } = machine({ repos: [{ full_name: "made-up/shop", archived: false, runs: [run(NOON - MIN, { name: `${"x".repeat(79)}\u{1F680}` })] }] });
  expect(doc(await collect(NOON), "github.runs").items[0].workflow).toBe("x".repeat(79));
});
