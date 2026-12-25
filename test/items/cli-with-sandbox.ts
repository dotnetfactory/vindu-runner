// The real commands with a sandbox that says it works and runs nothing. OFF names a kind that this version does not run.
// HOLD names a file in ~/.vindu: the command stops right before it writes that one, until the test makes the file "go on".
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../src/cli";
import { SHIPPED } from "../../src/sandbox";
import type { Source } from "../../src/sources";
import { State } from "../../src/state";
import { FakeSandbox } from "./helpers";

const machine: Source = { name: "machine", everySec: 60, onByDefault: true, usage: "vindu source on machine", collect: async ({ now }) => ({ definitions: [{ key: "machine.x", type: "series" }], points: [{ key: "machine.x", ts: now, value: 1 }] }) };
const off = process.env.OFF as "collector" | "action" | undefined;
if (off) for (const kinds of Object.values(SHIPPED)) kinds[off] = false;
if (process.env.HOLD) {
  const files = State.prototype as any; // writeBytes is private
  const { writeBytes } = files;
  files.writeBytes = function (this: State, name: string, bytes: unknown) {
    if (name === process.env.HOLD) {
      writeFileSync(join(process.env.HOME!, "held"), "");
      for (const end = Date.now() + 60_000; !existsSync(join(process.env.HOME!, "go on")); Bun.sleepSync(20)) if (Date.now() > end) process.exit(9); // the test is over
    }
    writeBytes.call(this, name, bytes);
  };
}
process.exit(await main(process.argv.slice(2), [machine], new FakeSandbox()));
