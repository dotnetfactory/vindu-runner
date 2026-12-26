import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LIMITS } from "../../src/protocol";
import type { Run } from "../../src/sources";
import { runProgram } from "../../src/sources/program";
import { script } from "../../src/sources/script";
import { hideKeys, State } from "../../src/state";
import { newHome } from "../core/helpers";
import { NOON, runner } from "./helpers";

setDefaultTimeout(30_000);

function machine({ limitSec = 5 } = {}) {
  const home = newHome();
  const logged: string[] = [];
  const run: typeof runProgram = (command, options) => runProgram(command, { ...options, limitSec: options?.limitSec === LIMITS.collectorRunSec ? limitSec : 60 });
  const source = script({ home, run });
  const file = (name: string, body: string, mode = 0o755) => {
    const path = join(home, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode });
    return path;
  };
  const on = (scripts: { name: string; path: string; everyMin?: number }[]) => {
    const collect = runner(source, { scripts: scripts.map((s) => ({ everyMin: 1, ...s })) });
    return (now: number, more: Partial<Run> = {}) => collect(now, { log: (text) => void logged.push(text), ...more });
  };
  return { home, logged, source, file, on };
}
function stored(secrets: Record<string, string>) {
  const state = new State(join(newHome(), ".vindu"));
  state.writeSecrets(secrets);
  return { state };
}
const print = (value: unknown) => `cat <<'END'\n${JSON.stringify(value)}\nEND`;
/** An object with so many levels. */
const nested = (levels: number): Record<string, unknown> => (levels === 1 ? { a: null } : { a: nested(levels - 1) });
const body = (key = "books") => ({ definitions: [{ key, type: "series", unit: "count", label: "Books" }], points: [{ key, ts: NOON, value: 3 }] });

test("each key gets script.<name>. in front, so a key of another source cannot be written", async () => {
  const { file, on } = machine();
  const path = file("a.sh", print({ ...body(), definitions: [...body().definitions, { key: "machine.cpu_pct", type: "latest", class: "content" }], snapshots: [{ key: "machine.cpu_pct", ts: NOON, doc: { items: [] } }] }));
  expect(await on([{ name: "reading", path }])(NOON)).toEqual({
    definitions: [
      { key: "script.reading.books", type: "series", unit: "count", label: "Books" },
      { key: "script.reading.machine.cpu_pct", type: "latest", class: "content" },
    ],
    points: [{ key: "script.reading.books", ts: NOON, value: 3 }],
    snapshots: [{ key: "script.reading.machine.cpu_pct", ts: NOON, doc: { items: [] } }],
  });
});

test("options: name, path and minutes, checked when they are typed; a second script is added, the same name changes", () => {
  const { home, source, file } = machine();
  const path = file("a.sh", "");
  const type = (args: string[], before?: unknown) => source.options!(args, before) as any;
  const good = ["--name", "reading", "--path", path, "--every", "5"];
  const first = type(good);
  expect(first).toEqual({ scripts: [{ name: "reading", path, everyMin: 5 }] });
  const both = type(["--name", "steps_2", "--path", path, "--every", "60"], first);
  expect(both.scripts.map((s: any) => s.name)).toEqual(["reading", "steps_2"]);
  expect(type(["--name", "reading", "--path", path, "--every", "1"], both).scripts).toEqual([{ name: "reading", path, everyMin: 1 }, both.scripts[1]]);
  expect(first.scripts[0].everyMin).toBe(5);
  expect(type([], both)).toEqual(both);
  expect(source.describe!(both)).toEqual([`reading: ${path}, every 5 minutes`, `steps_2: ${path}, every 60 minutes`]);
  expect(source.describe!(type([...good.slice(0, 5), "1"]))).toEqual([`reading: ${path}, every 1 minute`]);

  expect(source.onByDefault).toBe(false);
  const wrong = (change: Record<number, string>) => good.map((word, i) => change[i] ?? word);
  expect(() => type([])).toThrow("vindu source on script --name");
  expect(() => type(good.slice(0, 4))).toThrow("vindu source on script --name");
  for (const name of ["Reading", "reading-list", "a.b", "", "1a"]) expect(() => type(wrong({ 1: name }))).toThrow("name");
  for (const every of ["0", "1.5", "x", "", "1441", "1e2"]) expect(() => type(wrong({ 5: every }))).toThrow("minutes");
  expect(() => type(wrong({ 3: join(home, "gone") }))).toThrow("no file");
  expect(() => type(wrong({ 3: home }))).toThrow("no file");
  expect(() => type(wrong({ 3: file("b.sh", "", 0o644) }))).toThrow("chmod +x");
  mkdirSync(join(home, "Documents"));
  writeFileSync(join(home, "Documents/c.sh"), "", { mode: 0o755 });
  expect(() => script({ home, platform: "darwin" }).options!(wrong({ 3: join(home, "Documents/c.sh") }), undefined)).toThrow("macOS");
});

test("each script runs at its own interval, at once after a start, and once after a sleep", async () => {
  const { home, file, source } = machine();
  const path = file("a.sh", `echo "$0" >> "$HOME/ran-a"; echo '{}'`);
  const other = file("b.sh", `echo "$0" >> "$HOME/ran-b"; echo '{}'`);
  const ran = (name: string) => (existsSync(join(home, name)) ? readFileSync(join(home, name), "utf8").trim().split("\n").length : 0);
  const { signal } = new AbortController();
  const options = { scripts: [{ name: "a", path, everyMin: 1 }, { name: "b", path: other, everyMin: 5 }] };
  const run = runner(source, options);
  const at = async (minute: number) => (await run(NOON + minute * 60, { signal }), [ran("ran-a"), ran("ran-b")]);
  expect(await at(2)).toEqual([1, 1]);
  expect(await at(3)).toEqual([2, 1]);
  expect(await at(4)).toEqual([3, 1]);
  expect(await at(5)).toEqual([4, 2]);
  expect(await at(17)).toEqual([5, 3]);
  await run(NOON + 18 * 60); // turned on again: the service gives a new signal
  expect([ran("ran-a"), ran("ran-b")]).toEqual([6, 4]);
});

test("what is not a push body is an error with a reason, and nothing of it is sent", async () => {
  const { file, on } = machine();
  const wrong: [string, string][] = [
    ["echo 'not JSON'", "JSON"],
    [":", "JSON"],
    ["echo '[]'", "JSON"],
    ["echo '{}'; exit 3", "exit code 3"],
    ["kill -9 $$", "stopped"],
    [print({ ...body(), points: [{ key: "books", ts: NOON, value: "3" }] }), "value"],
    [print({ ...body(), points: [{ key: "books", value: 3 }] }), "ts"],
    [print({ ...body(), points: { key: "books" } }), "points"],
    [print({ definitions: [null] }), "definitions"],
    [print({ definitions: [{ key: "Books", type: "series" }] }), "key"],
    [print({ definitions: [{ key: "a.b.c", type: "series" }] }), "key"],
    [print({ definitions: [{ key: "books", type: "gauge" }] }), "type"],
    [print({ definitions: [{ key: "books", type: "series", unit: "Books!" }] }), "unit"],
    [print({ definitions: [{ key: "books", type: "series", class: "secret" }] }), "class"],
    [print({ definitions: [{ key: "books", type: "series", label: "x".repeat(81) }] }), "label"],
    [print({ definitions: [{ key: "books", type: "series", intervalSec: 5 }] }), "intervalSec"],
    [print({ snapshots: [{ key: "books", ts: NOON, doc: [] }] }), "doc"],
    [print({ snapshots: [{ key: "books", ts: NOON, doc: nested(LIMITS.docDepth + 1) }] }), "doc"],
    // So deep that JSON.stringify fails, which would end the service.
    [`cat <<'END'\n{"snapshots":[{"key":"books","ts":${NOON},"doc":{"a":${"[".repeat(40_000)}${"]".repeat(40_000)}}}]}\nEND`, "doc"],
  ];
  for (const [text, reason] of wrong) {
    const { problem, ...sent } = await on([{ name: "a", path: file("a.sh", text) }])(NOON);
    expect([text, problem?.state, problem?.message]).toEqual([text, "error", expect.stringContaining(reason)]);
    expect([sent.definitions, sent.points, sent.snapshots]).toEqual([[], [], []]);
    expect(problem!.message).not.toContain("Books!");
  }
});

test("a document of the greatest depth is sent", async () => {
  const { file, on } = machine();
  const sent = { definitions: [{ key: "books", type: "latest" }], snapshots: [{ key: "books", ts: NOON, doc: nested(LIMITS.docDepth) }] };
  const result = await on([{ name: "a", path: file("a.sh", print(sent)) }])(NOON);
  expect([result.problem, result.snapshots?.length]).toEqual([undefined, 1]);
});

test("a document is sent up to the size that the board takes, counted in bytes", async () => {
  const { file, on } = machine();
  const text = "\u00e9".repeat((LIMITS.docBytes - '{"text":""}'.length - 1) / 2); // two bytes each
  for (const [more, count] of [["a", 1], ["aa", 0]] as const) {
    const sent = { definitions: [{ key: "books", type: "latest" }], snapshots: [{ key: "books", ts: NOON, doc: { text: text + more } }] };
    const { snapshots, problem } = await on([{ name: "a", path: file("a.sh", print(sent)) }])(NOON);
    expect([snapshots?.length, problem?.state]).toEqual([count, count ? undefined : "error"]);
  }
});

test("one script that fails does not stop another, and its error stays until it works again", async () => {
  const { home, file, source } = machine();
  const { signal } = new AbortController();
  const options = { scripts: [{ name: "bad", path: file("bad.sh", `[ -f "$HOME/fixed" ] && echo '{}'`), everyMin: 5 }, { name: "good", path: file("good.sh", print(body())), everyMin: 1 }] };
  const run = runner(source, options);
  for (const minute of [0, 1]) {
    const result = await run(NOON + minute * 60, { signal });
    expect(result.points).toHaveLength(1);
    expect(result.problem?.message).toContain('"bad"');
  }
  writeFileSync(join(home, "fixed"), "");
  expect((await run(NOON + 300, { signal })).problem).toBeUndefined();
});

test("the error output stays in the local log, on one line and without control characters", async () => {
  const { file, on, logged } = machine();
  const result = await on([{ name: "a", path: file("a.sh", `printf 'first\\nsecond \\033[2J' >&2; ${print(body())}`) }])(NOON);
  expect(logged).toEqual([expect.stringMatching(/^script a: first second *\[2J$/)]);
  expect(JSON.stringify(result)).not.toContain("second");
});

test("a script is ended after its time, with the programs it started", async () => {
  const { home, file, on } = machine({ limitSec: 1 });
  const started = Date.now();
  const { problem } = await on([{ name: "a", path: file("a.sh", `sh -c 'sleep 3; echo late > "$HOME/late"' & sleep 60`) }])(NOON);
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(problem?.message).toContain(`${LIMITS.collectorRunSec} seconds`);
  await Bun.sleep(3500);
  expect(existsSync(join(home, "late"))).toBe(false);
});

test("a script that prints without end is ended at the limit", async () => {
  const { file, on } = machine();
  const started = Date.now();
  const { problem } = await on([{ name: "a", path: file("a.sh", "exec yes") }])(NOON);
  expect(problem?.message).toContain("256 KB");
  expect(Date.now() - started).toBeLessThan(5_000);
  const long = { ...body(), more: "x".repeat(LIMITS.pushBytes) };
  expect((await on([{ name: "a", path: file("b.sh", print(long)) }])(NOON)).problem?.message).toContain("256 KB");
});

test("turning the source off ends the script", async () => {
  const { file, on } = machine({ limitSec: 20 });
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 300);
  const started = Date.now();
  await on([{ name: "a", path: file("a.sh", "sleep 20") }])(NOON, { signal: stop.signal }).catch(() => {});
  expect(Date.now() - started).toBeLessThan(5_000);
});

test("a script that was removed or may not run any more", async () => {
  const { home, file, on } = machine();
  const path = file("a.sh", "echo '{}'");
  chmodSync(path, 0o644);
  for (const at of [path, join(home, "gone")]) expect((await on([{ name: "a", path: at }])(NOON)).problem?.message).toContain("could not be started");
});

test("a script gets the stored keys that it names at its top, and no other", async () => {
  const { home, file, on } = machine();
  const path = file("a.sh", `# vindu secrets: SHOP_KEY SHOP_2\n/usr/bin/env > "$HOME/env"\n${print(body())}`);
  const collect = on([{ name: "shop", path }]);
  expect((await collect(NOON, { secrets: { SHOP_KEY: "made up", SHOP_2: "2", OTHER: "no" } })).points).toHaveLength(1);
  const env = readFileSync(join(home, "env"), "utf8");
  expect([env.includes("\nSHOP_KEY=made up\n") || env.startsWith("SHOP_KEY=made up\n"), /^SHOP_2=2$/m.test(env), env.includes("OTHER")]).toEqual([true, true, false]);
});

test("a key that is not stored is named, and the script does not run", async () => {
  const { home, file, on } = machine();
  const path = file("a.sh", `# vindu secrets: SHOP_KEY, SHOP_2\ntouch "$HOME/ran"\n${print(body())}`);
  const { problem, points } = await on([{ name: "shop", path }])(NOON, { secrets: { SHOP_KEY: "made up" } });
  expect([problem!.message, points, existsSync(join(home, "ran"))]).toEqual(['The script "shop" needs a key. Type `vindu secret set SHOP_2`.', [], false]);
});

test("which keys a script names: only in a line of its own near the top", () => {
  const { file, source } = machine();
  const names = (text: string) => (source.secrets as (options: unknown) => string[])({ scripts: [{ name: "a", path: file("a.sh", text), everyMin: 1 }] });
  expect(names("# vindu secrets: SHOP_KEY")).toEqual(["SHOP_KEY"]);
  expect(names("// vindu secrets: A_1,B  C")).toEqual(["A_1", "B", "C"]);
  for (const text of ["# vindu secrets: shop", "echo vindu secrets: A", "# vindu secrets: A; rm", `${"#\n".repeat(3000)}# vindu secrets: A`, ""]) expect(names(text)).toEqual([]);
  expect((source.secrets as (options: unknown) => string[])(undefined)).toEqual([]);
  expect((source.secrets as (options: unknown) => string[])({ scripts: [{ name: "a", path: "/nowhere/a.sh", everyMin: 1 }] })).toEqual([]);
});

test("a regular run that prints a stored key sends nothing of that script, and the log does not get it either", async () => {
  const { logged, file, on } = machine();
  const KEY = "made-up-0123456789";
  const bad = file("bad.sh", `# vindu secrets: SHOP_KEY\necho "refused for $SHOP_KEY" >&2\necho "{\\"snapshots\\":[{\\"key\\":\\"a\\",\\"ts\\":${NOON},\\"doc\\":{\\"note\\":\\"x$SHOP_KEY\\"}}]}"`);
  const { state } = stored({ SHOP_KEY: KEY });
  const result = await on([{ name: "bad", path: bad }, { name: "good", path: file("good.sh", print(body())) }])(NOON, { secrets: { SHOP_KEY: KEY }, hideKeys: () => hideKeys(state) });
  expect([result.points!.length, result.snapshots, result.problem!.message]).toEqual([1, [], 'The script "bad" printed the value of SHOP_KEY, which is stored on this machine, so nothing of it is sent.']);
  expect(logged).toEqual(["script bad: refused for [SHOP_KEY]"]);
});

test("the log does not get a stored key of several lines", async () => {
  const { logged, file, on } = machine();
  const KEY = "-----BEGIN-----\nmade+up+0123\n-----END-----";
  const bad = file("bad.sh", `# vindu secrets: SHOP_KEY\necho "refused for $SHOP_KEY" >&2\nexit 1`);
  const { state } = stored({ SHOP_KEY: KEY });
  await on([{ name: "bad", path: bad }])(NOON, { secrets: { SHOP_KEY: KEY }, hideKeys: () => hideKeys(state) });
  expect(logged).toEqual(["script bad: refused for [SHOP_KEY]"]);
  expect(hideKeys(state).hide(JSON.stringify({ error: "refused", key: KEY }))).toBe('{"error":"refused","key":"[SHOP_KEY]"}');
});

test("no part of a key is left in the log when a script prints it again and again, or is ended in the middle of it", async () => {
  const LONG = Array.from({ length: 28 }, (_, i) => `made+up+${i}`.padEnd(64, "x")).join("\n");
  for (const [KEY, body, ending] of [
    [LONG, `for i in $(seq 200); do echo "$SHOP_KEY" >&2; done; echo "The shop refused it" >&2; exit 1`, "[SHOP_KEY] The shop refused it"],
    // It begins and ends with the same characters, so its start alone looks like the end of one
    [`-----BEGIN-----\n${LONG}\n-----END-----`, `echo "$SHOP_KEY refused" >&2; echo "----$SHOP_KEY" >&2`, "script bad: [SHOP_KEY] refused ----[SHOP_KEY]"],
    [LONG, `printf 'refused for %s' "$(echo "$SHOP_KEY" | head -n 9)" >&2; sleep 30`, "script bad: refused for [SHOP_KEY]"],
    ["made+up+0123456789", `printf 'https://example.com/?key=made%%2Bup%%2B01' >&2; sleep 30`, "script bad: https://example.com/?key=[SHOP_KEY]"],
  ]) {
    const { logged, file, on } = machine({ limitSec: 2 });
    const { state } = stored({ SHOP_KEY: KEY });
    await on([{ name: "bad", path: file("bad.sh", `# vindu secrets: SHOP_KEY\n${body}`) }])(NOON, { secrets: { SHOP_KEY: KEY }, hideKeys: () => hideKeys(state) });
    expect(logged).toEqual([expect.stringMatching(/^(?!.*made)/)]);
    expect(logged[0].endsWith(ending), logged[0].slice(-200)).toBe(true);
  }
});

test("a key with spaces that stands on two lines is not put together again in the log", async () => {
  const { logged, file, on } = machine();
  const KEY = "abcd efgh ijkl mnop";
  const { state } = stored({ SHOP_KEY: KEY });
  await on([{ name: "bad", path: file("bad.sh", `# vindu secrets: SHOP_KEY\necho "refused for $SHOP_KEY today" | fold -s -w 24 >&2\nexit 1`) }])(NOON, { secrets: { SHOP_KEY: KEY }, hideKeys: () => hideKeys(state) });
  expect(logged).toEqual(["script bad: refused for [SHOP_KEY] today"]);
});

test("a key that a tool broke over two lines is found, wherever it was broken", () => {
  const { state } = stored({ SHOP_KEY: "abcd efgh ijkl mnop", LONG_KEY: "made-up-0123456789", FILE: "-----BEGIN-----\nmade+up+0123\n-----END-----" });
  const { hide, hideInErrors, leaked } = hideKeys(state);
  for (const [text, shown] of [
    ["refused for abcd efgh\nijkl mnop today", "refused for [SHOP_KEY] today"],
    ["refused for abcd efgh \n    ijkl mnop\ntoday", "refused for [SHOP_KEY]\ntoday"],
    ["refused for abcdefghijklmnop", "refused for [SHOP_KEY]"],
    ["key made-up-\n0123456789.", "key [LONG_KEY]."],
    ["-----BEGIN-----\r\nmade+up+0123\r\n-----END----- x", "[FILE] x"],
    ["two  words\n stay as they are", "two  words\n stay as they are"],
  ]) expect([hide(text), hideInErrors(text)]).toEqual([shown, shown]);
  // Cut in the middle, and broken there too
  expect(hideInErrors("gh\n ijkl mnop was refused, made-up\n-01")).toBe("[SHOP_KEY] was refused, [LONG_KEY]");
  expect([...leaked].sort()).toEqual(["FILE", "LONG_KEY", "SHOP_KEY"]);
});

test("a script of a chat gets no more in its later runs than in its trial, and one that was connected by hand what the service has", async () => {
  const { home, file, on } = machine();
  mkdirSync(join(home, "vindu-scripts/orders"), { recursive: true });
  const own = file("own.sh", `/usr/bin/env > "$HOME/own"\n${print(body())}`);
  const chat = join(home, "vindu-scripts/orders/script");
  writeFileSync(chat, `#!/bin/sh\n# vindu secrets: SHOP_KEY\n/usr/bin/env > "$HOME/chat"\n${print(body())}`, { mode: 0o755 });
  process.env.OF_THE_SERVICE = "made-up";
  try {
    const { problem } = await on([{ name: "own", path: own }, { name: "orders", path: chat }])(NOON, { secrets: { SHOP_KEY: "made up" } });
    expect(problem).toBeUndefined();
  } finally {
    delete process.env.OF_THE_SERVICE;
  }
  const names = (file: string) => readFileSync(join(home, file), "utf8").trim().split("\n").filter((line) => !/^(PWD|SHLVL|_|OLDPWD|__CF_USER_TEXT_ENCODING)=/.test(line)).sort();
  expect(names("chat")).toEqual([`HOME=${home}`, "PATH=/usr/bin:/bin:/usr/sbin:/sbin", "SHOP_KEY=made up"]);
  expect(names("own")).toContain("OF_THE_SERVICE=made-up");
});

test("a key inside a JSON file is found as the file writes it", () => {
  const { state } = stored({ SHOP_FILE: String.raw`{"client_id":"a\u003d","private_key":"-----BEGIN-----\nmade\/up0123\u003d\u003d\n-----END-----\n"}`, SHOP_KEY: "made-up" });
  const line = String.raw`"private_key":"-----BEGIN-----\nmade\/up0123\u003d\u003d\n-----END-----\n"`;
  expect(hideKeys(state).hide(line)).toBe('"private_key":"[SHOP_FILE]"');
});

test("a stored key is found in a web address, without the space it was pasted with, and inside a JSON file", () => {
  const file = { client_id: "made-up-id", client_secret: "made-up-secret", token_uri: "https://example.com/token", inner: { api_key: "made-up-inner" } };
  const { state } = stored({ SHOP_KEY: "made+up/0123 4== ", SHOP_FILE: JSON.stringify(file) });
  const { hide } = hideKeys(state);
  for (const text of [encodeURIComponent("made+up/0123 4=="), new URLSearchParams({ a: "made+up/0123 4==" }).toString().slice(2), "made+up/0123 4=="]) expect(hide(`https://example.com/?key=${text}&a=1`)).toBe("https://example.com/?key=[SHOP_KEY]&a=1");
  expect(hide(file)).toEqual({ ...file, client_secret: "[SHOP_FILE]", inner: { api_key: "[SHOP_FILE]" } });
});
