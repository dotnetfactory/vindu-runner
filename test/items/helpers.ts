import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { removeHere, storeApproved } from "../../src/items";
import type { Item, ItemKind, Manifest } from "../../src/protocol";
import type { Job, Sandbox } from "../../src/sandbox";
import type { Output } from "../../src/sources/program";
import { accountOf, type State } from "../../src/state";

const hashOf = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

export const collector = {
  kind: "collector", name: "reading-list", version: 1, everySec: 3600, read: ["~/notes/books"], hosts: [] as string[], secrets: [] as string[],
  output: [{ key: "reading_list.finished", type: "series", unit: "count" }, { key: "reading_list.now", type: "latest" }],
} satisfies Manifest;
export const action = { kind: "action", name: "backup-now", version: 1, read: [], hosts: [], secrets: [], output: [] } satisfies Manifest;

export const text = (manifest: object, code = "console.log('made up')") => `${JSON.stringify(manifest, null, 2)}\n---\n${code}`;

/** An item as the server sends it. */
export function item(id: string, manifest: { kind: string; name: string; [field: string]: unknown }, code?: string, more: object = {}) {
  const payload = text(manifest, code);
  return { id, kind: manifest.kind as ItemKind, name: manifest.name, payload, sha256: hashOf(payload), state: "waiting" as "waiting" | "approved", ...more };
}

/** What a yes stores, and what `vindu remove` does, for the account that the machine is connected to now. */
export const store = (state: State, item: Item, seconds: number) => storeApproved(state, accountOf(state.config())!, item, seconds);
export const remove = (state: State, name: string) => removeHere(state, accountOf(state.config()), { name });

export const booksFolder = (home: string) => mkdirSync(join(home, "notes/books"), { recursive: true });

/** Answers in place of a sandbox, and remembers what it was asked to run. */
export class FakeSandbox implements Sandbox {
  readonly jobs: Job[] = [];
  problem?: string;
  ready = async () => this.problem;
  answer: () => Partial<Output> = () => ({ out: "{}" });
  run = async (job: Job): Promise<Output> => {
    this.jobs.push(job);
    return { ended: "exit", code: 0, out: "", err: "", ...this.answer() };
  };
}
