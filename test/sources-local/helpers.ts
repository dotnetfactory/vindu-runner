import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isField, isKey, isUnit, LIMITS, sourceOf } from "../../src/protocol";
import type { Collected, Run, Source } from "../../src/sources";
import type { Output } from "../../src/sources/program";

/** Wednesday, Dec 23, 2026, 12:00 UTC: a whole multiple of every interval. */
export const NOON = Date.UTC(2026, 11, 23, 12) / 1000;
export const MIN = 60;
export const HOUR = 3600;
export const DAY = 86_400;

export const runAt = (now: number, more: Partial<Run> = {}): Run => ({
  now,
  slot: now,
  options: undefined,
  content: false,
  secrets: {},
  memory: undefined,
  log: () => {},
  signal: new AbortController().signal,
  ...more,
});

/** Runs a source as the service does: `memory` and `since` come from the last run that worked. */
export function runner(source: Source, options?: unknown) {
  let since: number | undefined;
  let memory: any;
  return async (now: number, more: Partial<Run> = {}): Promise<Collected> => {
    const every = typeof source.everySec === "number" ? source.everySec : source.everySec(options);
    const slot = Math.floor(now / every) * every;
    // Through JSON, because the service keeps the memory in a file.
    const result = check(source.name, await source.collect(runAt(now, { slot, since, memory, options, ...more })));
    if (result.memory !== undefined) memory = JSON.parse(JSON.stringify(result.memory));
    since = slot;
    return result;
  };
}

/** What the server would refuse must not leave a source. */
export function check(name: string, result: Collected): Collected {
  const { definitions = [], points = [], snapshots = [] } = result;
  const types = new Map(definitions.map((d) => [d.key, d.type]));
  for (const { key, unit, label } of definitions) {
    if (!isKey(key) || sourceOf(key) !== name || (unit !== undefined && !isUnit(unit)) || (label ?? "").length > LIMITS.labelChars || !isStorable(label ?? "")) throw new Error(`bad definition ${key}`);
  }
  for (const { key, ts, value } of points) if (types.get(key) !== "series" || !Number.isInteger(ts) || !Number.isFinite(value)) throw new Error(`bad point ${key}`);
  for (const { key, ts, doc } of snapshots) {
    if (types.get(key) !== "latest" || !Number.isInteger(ts) || Buffer.byteLength(JSON.stringify(doc)) > LIMITS.docBytes) throw new Error(`bad document ${key}`);
    const paths = new Set<string>();
    walk(doc, "", 1, paths);
    if (paths.size > LIMITS.docPaths) throw new Error(`too many fields in ${key}`);
  }
  return result;
}

/** Postgres refuses a document with half an emoji or with \0. */
const isStorable = (text: string) => text.isWellFormed() && !text.includes("\0");

function walk(value: unknown, path: string, depth: number, paths: Set<string>) {
  if (typeof value === "string" && !isStorable(value)) throw new Error(`a broken character at ${path}`);
  if (value === null || typeof value !== "object") return void paths.add(path);
  if (depth > LIMITS.docDepth) throw new Error(`too deep at ${path}`);
  for (const [name, inner] of Object.entries(value)) {
    if (!Array.isArray(value) && !isField(name)) throw new Error(`bad field ${name}`);
    walk(inner, Array.isArray(value) ? `${path}[]` : `${path}.${name}`, depth + 1, paths);
  }
}

export const points = ({ points = [] }: Collected) => Object.fromEntries(points.map((p) => [p.key, p.value]));
export const doc = ({ snapshots = [] }: Collected, key: string) => snapshots.find((s) => s.key === key)?.doc as any;

/** Writes a file with everything above it. `at` is its time of change. */
export function put(file: string, text: string, at?: number) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  if (at) utimesSync(file, at, at);
}

/** Answers for programs, by the start of the command. Everything that was asked is in `asked`. */
export function madeUp(answers: Record<string, string | Partial<Output>>) {
  const asked: string[] = [];
  const run = async (command: string[]): Promise<Output> => {
    const line = command.join(" ");
    asked.push(line);
    const found = Object.keys(answers).find((start) => line.startsWith(start));
    if (!found) return { ended: "not_started", code: null, out: "", err: "" };
    const answer = answers[found];
    return { ended: "exit", code: 0, out: "", err: "", ...(typeof answer === "string" ? { out: answer } : answer) };
  };
  return { run, asked };
}

