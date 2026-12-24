import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Output } from "../../src/sources/program";
import { github } from "../../src/sources/github";
import { newHome } from "../core/helpers";
import { doc, MIN, NOON, points, runner } from "../sources-local/helpers";
import { expectListed, problem, provider, type Call } from "./helpers";

setDefaultTimeout(30_000);

const GH = "/made-up/bin/gh";
type Repo = { full_name: string; archived: boolean; runs?: object[] };
const run = (at: number, more = {}) => ({ name: "Tests", status: "completed", conclusion: "success", run_started_at: new Date(at * 1000).toISOString(), ...more });

/** GitHub with made-up repositories, and a gh that prints what the real one prints. */
function machine({ orgs = [] as string[], prs = 0, issues = 0, repos = [] as Repo[] } = {}) {
  const github_ = { orgs, prs, issues, repos };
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
    const repo = github_.repos.find((r) => pathname === `/repos/${r.full_name}/actions/runs`);
    return repo ? { total_count: repo.runs?.length ?? 0, workflow_runs: (repo.runs ?? []).slice(0, Number(q.get("per_page"))) } : Response.json({ message: "Not Found" }, { status: 404 });
  });
  const commands: string[][] = [];
  const gh = async (command: string[]): Promise<Output> => {
    commands.push(command);
    const response = await fetch(`https://api.github.com/${command.at(-1)}`, { method: command[command.indexOf("--method") + 1] });
    const head = [`HTTP/2.0 ${response.status} ${response.statusText}`, ...[...response.headers].map(([name, value]) => `${name}: ${value}\r`), "\r\n"].join("\n");
    return { ended: "exit", code: response.ok ? 0 : 1, out: head + (await response.text()), err: response.ok ? "" : `gh: secret words (HTTP ${response.status})\n` };
  };
  return { github: github_, calls, commands, stop, answer: (f: typeof special) => void (special = f), collect: runner(github({ run: gh }), { gh: GH }) };
}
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
  for (const command of commands) expect(command.slice(0, -1)).toEqual([GH, "api", "--include", "--method", "GET", "--hostname", "github.com"]);
});

test("many organizations: all pages of the list are read, and the searches are split and added up", async () => {
  const orgs = Array.from({ length: 101 }, (_, i) => `a-rather-long-name-for-an-org-${i}`);
  const { collect, calls, github } = machine({ orgs });
  await collect(NOON);
  const all = searches(calls);
  expect(all.every((q) => q.length <= 256 && q.split(" OR ").length <= 6)).toBe(true);
  const pulls = all.filter((q) => q.startsWith("is:pr"));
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
