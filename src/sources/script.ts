// The owner's own programs. Each prints the body of a push as JSON, and its keys get "script.<name>." in front.
import { accessSync, closeSync, constants, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isField, isKey, isUnit, LIMITS, type Definition, type KeyClass, type Point, type PushRequest, type Snapshot } from "../protocol";
import { realPlace, WHY_PRIVATE } from "./folders";
import { runProgram, type Output } from "./program";
import { SourceProblem, type Run, type Source } from "./source";

const USAGE = "vindu source on script --name <name> --path <file> --every <minutes>";
const MAX_MINUTES = LIMITS.intervalMaxSec / 60;
const CLASSES: readonly KeyClass[] = ["normal", "content", "health"];

/** The keys that a script asks for, in a line at its top such as "# vindu secrets: SHOP_KEY". Whoever reads the script sees them there. */
export const secretsIn = (text: string) => /^\W*vindu secrets:([A-Z0-9_, \t]+)$/m.exec(text.slice(0, TOP_CHARS))?.[1].match(/[A-Z][A-Z0-9_]*/g) ?? [];
const TOP_CHARS = 4_096;

function secretsOfFile(path: string): string[] {
  try {
    const file = openSync(path, "r");
    try {
      const top = Buffer.alloc(TOP_CHARS);
      return secretsIn(top.toString("latin1", 0, readSync(file, top)));
    } finally {
      closeSync(file);
    }
  } catch {
    return []; // the run says what is wrong with the file
  }
}

/** Where the script of a chat with the customer's own AI lies, see make.ts */
export const chatFolder = (home: string, name: string) => join(home, "vindu-scripts", name);
/** All that such a script gets beside its keys, at its trial and at every run later: what the customer said yes to is what it did with this. */
export const chatEnv = (home: string) => ({ ...Object.fromEntries(Object.keys(process.env).map((name) => [name, undefined])), HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" });

type Script = { name: string; path: string; everyMin: number };
type Options = { scripts: Script[] };
type Data = Required<Omit<PushRequest, "sources">>;

export function script({ home = homedir(), platform = process.platform, run = runProgram } = {}): Source {
  /** Under the signal of a run, which is a new one each time the source is started. So every script then runs at once. */
  const started = new WeakMap<AbortSignal, Map<string, { at: number; problem?: string }>>();

  async function collectOne({ name, path }: Script, { log, signal, secrets, hideKeys }: Run): Promise<Data> {
    const names = secretsOfFile(path);
    const missing = names.find((secret) => !Object.hasOwn(secrets, secret));
    if (missing) throw new Error(`needs a key. Type \`vindu secret set ${missing}\``);
    const own = Object.fromEntries(names.map((secret) => [secret, secrets[secret]]));
    // Before the run: a key that is removed during it is in its hands already. Twice, because only what it prints as data counts
    const [keys, errors] = [hideKeys?.(), hideKeys?.()];
    const output = await run([path], { limitSec: LIMITS.collectorRunSec, limitBytes: LIMITS.pushBytes, cwd: home, env: { ...(path === join(chatFolder(home, name), "script") && chatEnv(home)), ...own, HOME: home }, signal, hide: errors?.hideInErrors });
    if (output.ended === "not_started") throw new Error("could not be started. The file must be there, start with a line such as #!/bin/sh, and be allowed to run (chmod +x)");
    const data = readOutput(output, `script.${name}.`, (line) => signal.aborted || log(`script ${name}: ${errors?.hide(line) ?? line}`)); // again: in one line, a key that was on two is whole
    keys?.hide(data);
    if (keys?.leaked.size) throw new Error(`printed the value of ${[...keys.leaked].join(", ")}, which is stored on this machine, so nothing of it is sent`);
    return data;
  }

  return {
    name: "script",
    everySec: 60, // each script has its own interval on top of this
    onByDefault: false,
    usage: USAGE,
    secrets: (options?: Options) => (options?.scripts ?? []).flatMap(({ path }) => secretsOfFile(path)),
    options(args, before?: Options): Options {
      if (!args.length && before) return before;
      const text = { type: "string" } as const;
      const { name, path, every } = parseArgs({ args, options: { name: text, path: text, every: text } }).values;
      if (name === undefined || path === undefined || every === undefined) throw new Error(`Say which file to run and how often: ${USAGE}`);
      if (!isField(name)) throw new Error("The name has small letters, digits and _, and starts with a letter, such as reading_list.");
      const everyMin = /^\d+$/.test(every) ? Number(every) : 0;
      if (everyMin < 1 || everyMin > MAX_MINUTES) throw new Error(`--every takes whole minutes, from 1 to ${MAX_MINUTES}.`);
      const file = resolve(path);
      let real;
      try {
        real = realPlace(file, { home, platform });
        if (real && !statSync(real).isFile()) throw new Error("a folder");
      } catch {
        throw new Error(`There is no file ${file}.`);
      }
      if (!real) throw new Error(`${file} is not possible: ${WHY_PRIVATE}`);
      try {
        accessSync(file, constants.X_OK);
      } catch {
        throw new Error(`${file} may not run yet. Type: chmod +x '${file}'`);
      }
      const added = { name, path: file, everyMin };
      const scripts = before?.scripts ?? [];
      return { scripts: scripts.some((s) => s.name === name) ? scripts.map((s) => (s.name === name ? added : s)) : [...scripts, added] };
    },
    describe: ({ scripts }: Options) => scripts.map(({ name, path, everyMin }) => `${name}: ${path}, every ${everyMin} ${everyMin === 1 ? "minute" : "minutes"}`),

    async collect(run) {
      const { now, options, signal } = run;
      const last = started.get(signal) ?? new Map<string, { at: number; problem?: string }>();
      started.set(signal, last);
      const all: Data = { definitions: [], points: [], snapshots: [] };
      const slot = (at: number, { everyMin }: Script) => Math.floor(at / (everyMin * 60));
      await Promise.all(
        (options as Options).scripts.map(async (item) => {
          const before = last.get(item.name);
          if (before && slot(before.at, item) === slot(now, item)) return;
          try {
            const { definitions, points, snapshots } = await collectOne(item, run);
            all.definitions.push(...definitions);
            all.points.push(...points);
            // The board takes no larger one. Kept here, because what the service or the board says is gone by the next minute.
            const small = snapshots.filter(({ doc }) => Buffer.byteLength(JSON.stringify(doc)) <= LIMITS.docBytes);
            all.snapshots.push(...small);
            const problem = small.length < snapshots.length ? `The script "${item.name}" printed a document larger than ${LIMITS.docBytes / 1024} KB, so it is left out. The rest is sent.` : undefined;
            last.set(item.name, { at: now, problem });
          } catch (error) {
            last.set(item.name, { at: now, problem: `The script "${item.name}" ${(error as Error).message}.` });
          }
        }),
      );
      const problems = [...last.values()].flatMap(({ problem }) => problem ?? []);
      return { ...all, problem: problems.length ? new SourceProblem("error", problems.join(" ")) : undefined };
    },
  };
}

/** What a script or a collector printed, with `prefix` before each key. An error starts after the name of the program. The error output goes to `log`, in one line. */
export function readOutput({ ended, code, out, err }: Output, prefix: string, log: (line: string) => void): Data {
  if (err.trim()) log(err.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ").trim());
  if (ended === "time") throw new Error(`took more than ${LIMITS.collectorRunSec} seconds and was ended`);
  if (ended === "size") throw new Error(`printed more than ${LIMITS.pushBytes / 1024} KB and was ended`);
  if (code === null) throw new Error("was stopped by the system");
  if (code !== 0) throw new Error(`ended with exit code ${code}`);
  return pushBody(prefix, out);
}

/**
 * What a script printed, with full keys. The server refuses a whole push for a wrong type, and other sources share the
 * push, so types are checked here. The error names the field and never what stands in it.
 */
function pushBody(prefix: string, text: string): Data {
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {}
  if (!isObject(body)) throw new Error("printed something that is not a JSON object");

  const list = (field: keyof Data) => {
    const items = body[field] ?? [];
    if (!Array.isArray(items) || !items.every(isObject)) throw new Error(`printed "${field}" that is not a list of objects`);
    return items.map((item) => {
      const key = `${prefix}${item.key}`;
      const take = <T>(part: string, good: boolean, value: T) => {
        if (!good) throw new Error(`printed a wrong "${part}" in "${field}"`);
        return value;
      };
      take("key", typeof item.key === "string" && isKey(key), key);
      return { item, key, take };
    });
  };
  return {
    definitions: list("definitions").map(({ item: { type, unit, class: level, label, intervalSec }, key, take }): Definition => ({
      key,
      type: take("type", type === "series" || type === "latest", type),
      ...(unit !== undefined && { unit: take("unit", isUnit(unit), unit) }),
      ...(level !== undefined && { class: take("class", CLASSES.includes(level), level) }),
      ...(label !== undefined && { label: take("label", typeof label === "string" && label.length <= LIMITS.labelChars, label) }),
      ...(intervalSec !== undefined && { intervalSec: take("intervalSec", Number.isInteger(intervalSec) && intervalSec >= LIMITS.intervalMinSec && intervalSec <= LIMITS.intervalMaxSec, intervalSec) }),
    })),
    points: list("points").map(({ item: { ts, value }, key, take }): Point => ({ key, ts: take("ts", Number.isInteger(ts), ts), value: take("value", Number.isFinite(value), value) })),
    snapshots: list("snapshots").map(({ item: { ts, doc }, key, take }): Snapshot => ({ key, ts: take("ts", Number.isInteger(ts), ts), doc: take("doc", isObject(doc) && isWithin(doc, LIMITS.docDepth), doc) })),
  };
}

/** Looks no deeper than that, because a document can be nested so deeply that JSON.stringify fails later. */
const isWithin = (value: unknown, levels: number): boolean => typeof value !== "object" || value === null || (levels > 0 && Object.values(value).every((inner) => isWithin(inner, levels - 1)));

const isObject = (value: unknown): value is Record<string, any> => typeof value === "object" && value !== null && !Array.isArray(value);
