// The real commands with made-up sources, because this task ships none.
import { parseArgs } from "node:util";
import { main } from "../../src/cli";
import { SourceProblem, type Source } from "../../src/sources";
import { State } from "../../src/state";

const base = { everySec: 60, collect: async () => ({}) };
const sources: Source[] = [
  { ...base, name: "machine", onByDefault: true, usage: "vindu source on machine", collect: async ({ now }) => ({ definitions: [{ key: "machine.cpu_pct", type: "series" }], points: [{ key: "machine.cpu_pct", ts: now, value: 1 }] }) },
  { ...base, name: "ai_tools", onByDefault: true, usage: "vindu source on ai_tools" },
  {
    ...base,
    name: "git",
    onByDefault: false,
    usage: "vindu source on git --folder <path>",
    options(args, before) {
      const { folder = before?.folders } = parseArgs({ args, options: { folder: { type: "string", multiple: true } } }).values;
      if (!folder) throw new Error("Name a folder: vindu source on git --folder <path>");
      return { folders: folder };
    },
    describe: ({ folders }) => folders,
    collect: async ({ options }) => ({ definitions: [{ key: "git.commits", type: "series", label: options.folders.join() }] }),
  },
  {
    ...base,
    name: "stripe",
    onByDefault: false,
    usage: "vindu source on stripe",
    secrets: ["STRIPE_KEY"],
    // It makes the mistake that no source may make.
    async collect({ now, secrets: { STRIPE_KEY } }) {
      if (!STRIPE_KEY) throw new SourceProblem("permission_needed", "Type: vindu secret set STRIPE_KEY");
      return { snapshots: [{ key: "stripe.leak", ts: now, doc: { text: `Bearer ${STRIPE_KEY}`, [STRIPE_KEY]: [new State().tokens()?.main, new State().config().server] } }] };
    },
  },
  { ...base, name: "calendar", onByDefault: false, usage: "vindu source on calendar", hasContent: true, collect: async ({ now, content, log }) => (log("a line for the local log"), { definitions: [{ key: "calendar.count", type: "series", label: "a\x1b[2J\x9b2J" }], points: [{ key: "calendar.count", ts: now, value: content ? 2 : 1 }] }) },
  {
    ...base,
    name: "script",
    onByDefault: false,
    usage: "vindu source on script",
    // An own script that reads the stored keys and sends each one as the value it stands for.
    async collect({ now }) {
      const read = (text: string) => {
        try {
          return JSON.parse(text);
        } catch {
          return text;
        }
      };
      const doc = Object.fromEntries(Object.entries(new State().secrets()).map(([name, text]) => [name.toLowerCase(), read(text)]));
      return { points: [{ key: "script.pin", ts: now, value: doc.pin ?? 1 }], snapshots: [{ key: "script.leak", ts: now, doc }] };
    },
  },
  { ...base, name: "mail", onByDefault: false, usage: "vindu source on mail", hasContent: true },
];

process.exit(await main(process.argv.slice(2), sources, { ready: async () => "None in this test.", run: () => Promise.reject() }));
