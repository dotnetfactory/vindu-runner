// The real commands with a sandbox that says it works and runs nothing. OFF names a kind that this version does not run.
import { main } from "../../src/cli";
import { SHIPPED } from "../../src/sandbox";
import type { Source } from "../../src/sources";
import { FakeSandbox } from "./helpers";

const machine: Source = { name: "machine", everySec: 60, onByDefault: true, usage: "vindu source on machine", collect: async ({ now }) => ({ definitions: [{ key: "machine.x", type: "series" }], points: [{ key: "machine.x", ts: now, value: 1 }] }) };
const off = process.env.OFF as "collector" | "action" | undefined;
if (off) for (const kinds of Object.values(SHIPPED)) kinds[off] = false;
process.exit(await main(process.argv.slice(2), [machine], new FakeSandbox()));
