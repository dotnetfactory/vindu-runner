// Runs every source of this folder once in HOME and prints each path it gave to the file system or to a program.
import { createRequire } from "node:module";
import { homedir } from "node:os";

const seen = new Set<string>();
const note = (value: unknown) => {
  if (Array.isArray(value)) value.forEach(note);
  else if (typeof value === "string" || value instanceof URL) seen.add(String(value));
};
const wrap = (object: any) => {
  for (const [name, original] of Object.entries(object)) {
    if (typeof original !== "function" || /^[A-Z]/.test(name)) continue;
    object[name] = Object.assign((...args: unknown[]) => (note(args[0]), (original as any).apply(object, args)), original);
  }
};
const require = createRequire(import.meta.url);
wrap(require("node:fs"));
wrap(require("node:fs/promises"));
wrap(require("node:child_process"));
for (const name of ["file", "spawn", "spawnSync"] as const) {
  const original = Bun[name] as (...args: unknown[]) => unknown;
  (Bun as any)[name] = (...args: unknown[]) => (note(args[0]), original.apply(Bun, args));
}

// After the wrapping, so the sources get the wrapped functions.
const { sources } = await import("../../src/sources");
const now = Math.floor(Date.now() / 60_000) * 60;
const options: Record<string, unknown> = { git: { folders: [homedir()] }, script: { scripts: [{ name: "made_up", path: "/usr/bin/true", everyMin: 1 }] }, github: { gh: "/usr/bin/true" } };
for (const source of sources) await source.collect({ now, slot: now, options: options[source.name], content: false, secrets: {}, memory: undefined, log: () => {}, signal: new AbortController().signal }).catch(() => {});
console.log(JSON.stringify([...seen]));
