import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE, FakeServer } from "../../scripts/fake-server";
import { approvedText, readItems } from "../../src/items";
import { accountOf, State } from "../../src/state";
import { modes, newHome } from "../core/helpers";
import { action, booksFolder, collector, item, store } from "./helpers";

setDefaultTimeout(60_000);

const ENTRY = join(import.meta.dir, "cli-with-sandbox.ts");
const cleanUp: (() => unknown)[] = [];
afterEach(async () => {
  for (const end of cleanUp.splice(0)) await end();
});

const QUESTION = "Type yes or no:";

/** A paired machine and a server with items. */
function setup(...items: ReturnType<typeof item>[]) {
  const home = newHome();
  booksFolder(home);
  const server = new FakeServer();
  server.items = items;
  const listener = server.listen();
  cleanUp.push(() => listener.stop(true));
  const state = new State(join(home, ".vindu"));
  state.writeTokens({ device: FAKE.deviceId, main: FAKE.main });
  state.writeConfig({ server: listener.url.origin, device: { id: FAKE.deviceId, name: FAKE.name, email: FAKE.email, accountId: FAKE.accountId }, sources: {} });
  const env = (more: object) => ({ PATH: process.env.PATH, HOME: home, ...more });

  /** Runs a command without a terminal. */
  async function vindu(args: string[], input = "", more = {}) {
    const child = Bun.spawn([process.execPath, ENTRY, ...args], { env: env(more), stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([child.stdout.text(), child.stderr.text()]);
    return { code: await child.exited, out: out + err };
  }
  /** Types one answer after each question, and `early` before the command starts. Without an answer, Ctrl-D. */
  async function approve(answers: string[], args: string[] = [], more = {}, early = "") {
    let screen = "";
    let asked = 0;
    const terminal = new Bun.Terminal({
      cols: 200, rows: 50,
      data(terminal, data) {
        screen += new TextDecoder().decode(data);
        while (screen.split(QUESTION).length - 1 > asked) {
          const answer = answers[asked++];
          setTimeout(() => terminal.closed || terminal.write(answer ?? "\x04"), answer ? 0 : 300); // late, so that an answer from before would be taken first
        }
      },
    });
    terminal.write(early);
    const child = Bun.spawn([process.execPath, ENTRY, "approve", ...args], { env: env(more), terminal });
    cleanUp.push(() => (child.kill(), terminal.close()));
    const code = await child.exited;
    await Bun.sleep(50); // the last lines on their way through the terminal
    return { code, asked, out: screen.replaceAll("\r\n", "\n").replaceAll(/\x1b\[[\d;]*m/g, "") };
  }
  const decisions = () => server.requests.filter((r) => r.method === "POST" && r.path.startsWith("/runner/items/")).map(({ path, body }) => [path.split("/")[3], body]);
  const stored = () => readItems(state).map(({ id, state }) => `${id} ${state}`);
  return { home, server, listener, state, vindu, approve, decisions, stored, copy: (id: string) => join(home, ".vindu/items", `${id}.txt`) };
}

describe("approve", () => {
  test("shows the text as it came, what a yes means, and stores exactly these bytes after a yes", async () => {
    const one = item("item-1", { ...collector, hosts: ["api.example.com"], secrets: ["SHOP_KEY"] }, "// é\n---\n  await read();\t\n\n");
    const m = setup(one);
    await m.vindu(["secret", "set", "SHOP_KEY"], "made-up-secret");
    const { code, asked, out } = await m.approve(["yes\r"]);
    expect([code, asked]).toEqual([0, 1]);
    expect(out).toContain(one.payload.trimEnd());
    const meaning = out.slice(out.indexOf("await read()"), out.indexOf(QUESTION));
    for (const part of ["~/notes/books", "api.example.com", "SHOP_KEY", "every hour", "Each host listed here can receive anything this collector reads."]) expect(meaning).toContain(part);
    expect(out).not.toContain("only talk to");
    expect(out).not.toContain("made-up-secret");

    expect(readFileSync(m.copy("item-1"))).toEqual(Buffer.from(one.payload));
    expect(readItems(m.state)).toEqual([expect.objectContaining({ id: "item-1", kind: "collector", name: "reading-list", sha256: one.sha256, state: "approved" })]);
    expect(m.decisions()).toEqual([["item-1", { sha256: one.sha256, state: "approved" }]]);
    expect(modes(m.home).filter((line) => line.startsWith("items"))).toEqual(["items 700", "items/item-1.json 600", "items/item-1.txt 600"]);
    expect((await m.approve([])).out).toContain("Nothing waits for your answer");
  });

  test("hidden characters are codes, in the manifest too, and the stored bytes keep them", async () => {
    const m = setup(item("item-1", { ...action }, "echo a\u202e \x1b[2J\u200b"), item("item-2", { ...collector, name: "x", output: [{ key: "x.y", type: "series" }], read: ["~/\u202eb"] }));
    const { out } = await m.approve(["yes\r"]);
    expect(out).toContain("echo a\\u{202E} \\u{1B}[2J\\u{200B}");
    expect(out).not.toMatch(/[\u202e\u200b]|\x1b\[2J/);
    expect(readFileSync(m.copy("item-1"), "utf8")).toEndWith("echo a\u202e \x1b[2J\u200b");
  });

  test("an action: says that it runs as the user and outside the sandbox", async () => {
    const m = setup(item("item-1", action, "make backup"));
    const { out } = await m.approve(["yes\r"]);
    expect(out).toContain("runs as you, outside the sandbox");
    expect(m.stored()).toEqual(["item-1 approved"]);
  });

  for (const [what, typed] of Object.entries({ Return: "\r", "the end of input": "\x04", y: "y\r", YES: "YES\r", "yes and more": "yes please\r" }))
    test(`${what} is no yes: nothing is stored or sent, and it waits on`, async () => {
      const m = setup(item("item-1", collector));
      const { asked } = await m.approve([typed]);
      expect([asked, m.stored(), m.decisions(), existsSync(m.copy("item-1"))]).toEqual([1, [], [], false]);
    });

  for (const typed of ["no\r", "n\r"])
    test(`${typed.trim()} rejects it`, async () => {
      const one = item("item-1", collector);
      const m = setup(one);
      await m.approve([typed]);
      expect(m.decisions()).toEqual([["item-1", { sha256: one.sha256, state: "rejected" }]]);
      expect(m.stored()).toEqual([]);
      expect((await m.approve([])).asked).toBe(0);
    });

  test("an answer that was typed before its question is none", async () => {
    const m = setup(item("item-1", collector), item("item-2", action));
    const { asked } = await m.approve(["yes\ryes\r"], [], {}, "yes\ryes\r");
    expect([asked, m.stored()]).toEqual([2, ["item-1 approved"]]);
    expect(m.server.items[1].state).toBe("waiting");
  });

  test("one at a time, or only the one that is named", async () => {
    const m = setup(item("item-1", collector), item("item-2", action));
    const { asked } = await m.approve(["yes\r"], ["backup-now"]);
    expect([asked, m.stored()]).toEqual([1, ["item-2 approved"]]);
    expect((await m.approve([], ["nothing-here"])).code).toBe(1);
    const both = setup(item("item-1", collector), item("item-2", action));
    expect((await both.approve(["no\r", "yes\r"])).asked).toBe(2);
    expect([both.stored(), both.decisions().map(([id, body]) => [id, body.state])]).toEqual([["item-2 approved"], [["item-1", "rejected"], ["item-2", "approved"]]]);
  });

  test("a hash that is not the one of the bytes is refused, and nothing is asked", async () => {
    const one = item("item-1", collector);
    const m = setup({ ...one, payload: one.payload + " " });
    const { code, asked, out } = await m.approve(["yes\r"]);
    expect([code, asked, m.decisions(), m.stored()]).toEqual([1, 0, [], []]);
    expect(out).toContain("reading-list was refused");
  });

  test("a manifest that breaks a rule is refused before the question, and the next one is still asked", async () => {
    const m = setup(item("item-1", { ...collector, hosts: ["*.example.com"] }), item("item-2", { ...collector, name: "keys", read: ["~/.ssh"], output: [{ key: "keys.count", type: "series" }] }), item("item-3", action));
    const { code, asked, out } = await m.approve(["yes\r"]);
    expect([code, asked, m.stored()]).toEqual([1, 1, ["item-3 approved"]]);
    for (const name of ["reading-list", "keys"]) expect(out).toContain(`${name} was refused`);
  });

  test("an id that is no plain word writes no file", async () => {
    const m = setup(item("../../out", collector));
    const { code, asked } = await m.approve(["yes\r"]);
    expect([code, asked, existsSync(join(m.home, "out.txt"))]).toEqual([1, 0, false]);
  });

  test("a missing secret: says what to type and asks nothing", async () => {
    const m = setup(item("item-1", { ...collector, secrets: ["SHOP_KEY"] }));
    const { asked, out } = await m.approve(["yes\r"]);
    expect([asked, m.decisions()]).toEqual([0, []]);
    expect(out).toContain("vindu secret set SHOP_KEY");
  });

  test("a name that an approved item of the other kind has is refused", async () => {
    const m = setup(item("item-1", { ...action, name: "reading-list" }));
    await m.approve(["yes\r"]);
    m.server.items.push(item("item-2", collector));
    const { asked, out } = await m.approve(["yes\r"]);
    expect([asked, m.stored()]).toEqual([0, ["item-1 approved"]]);
    expect(out).toContain("vindu remove reading-list");
  });

  test("a new version takes the place of the old one", async () => {
    const m = setup(item("item-1", collector));
    await m.approve(["yes\r"]);
    m.server.items.push(item("item-2", { ...collector, version: 2 }));
    expect(m.stored()).toEqual(["item-1 approved"]);
    await m.approve(["yes\r"]);
    expect([m.stored(), existsSync(m.copy("item-1"))]).toEqual([["item-2 approved"], false]);
  });

  for (const told of [204, 500])
    test(`a no to a new version leaves the old one running, and says so (the board answers ${told})`, async () => {
      const m = setup(item("item-1", collector));
      await m.approve(["yes\r"]);
      m.server.items.push(item("item-2", { ...collector, version: 2 }));
      if (told === 500) m.server.reply("/runner/items/item-2", 500);
      const { out } = await m.approve(["no\r"]);
      expect(m.stored()).toEqual(["item-1 approved"]);
      expect(out).toMatch(/This new version of reading-list (will|does) not run\. The one you approved before goes on\. To stop it: vindu remove reading-list/);
    });

  test("a new version that is refused leaves the old one running, and says so", async () => {
    const m = setup(item("item-1", collector));
    await m.approve(["yes\r"]);
    m.server.items.push(item("item-2", { ...collector, version: 2, secrets: ["SHOP_KEY"] }));
    const { asked, out } = await m.approve(["yes\r"]);
    expect([asked, m.stored()]).toEqual([0, ["item-1 approved"]]);
    expect(out).toContain("Nothing was asked, so it does not run. The one you approved before goes on. To stop it: vindu remove reading-list");
    expect(out).not.toContain("Nothing runs");
  });

  test("nothing is said of an older version that does not run", async () => {
    const m = setup(item("item-1", collector));
    await m.approve(["yes\r"]);
    writeFileSync(m.copy("item-1"), "x");
    m.server.items = [item("item-2", { ...collector, version: 2 })];
    const { out } = await m.approve(["no\r"]);
    expect(out).toContain("reading-list will not run.");
    expect(out).not.toContain("goes on");
  });

  test("409 changed: nothing is stored", async () => {
    const m = setup(item("item-1", collector));
    m.server.reply("/runner/items/item-1", 409, { error: "Another one now", code: "changed" });
    const { code, out } = await m.approve(["yes\r"]);
    expect([code, m.stored(), existsSync(m.copy("item-1"))]).toEqual([1, [], false]);
    expect(out).toContain("vindu approve reading-list");
  });

  test("a machine that was removed stores nothing", async () => {
    const m = setup(item("item-1", collector));
    m.server.reply("/runner/items/item-1", 401);
    expect([(await m.approve(["yes\r"])).code, m.stored()]).toEqual([1, []]);
  });

  test("a yes whose answer is lost counts on the machine, and is not asked again", async () => {
    const m = setup(item("item-1", collector));
    m.server.reply("/runner/items/item-1", 500);
    const { code } = await m.approve(["yes\r"]);
    expect([code, m.stored()]).toEqual([0, ["item-1 approved"]]);
    m.server.recover();
    expect((await m.approve(["yes\r"])).asked).toBe(0);
  });

  test("a copy that was changed or lost is shown again from the server, and runs again after a yes", async () => {
    const one = item("item-1", collector);
    const m = setup(one);
    await m.approve(["yes\r"]);
    for (const harm of [() => writeFileSync(m.copy("item-1"), one.payload.replace("3600", "3601")), () => rmSync(m.copy("item-1")), () => rmSync(join(m.home, ".vindu/items"), { recursive: true })]) {
      harm();
      expect(m.stored()).not.toEqual(["item-1 approved"]);
      const { asked, out } = await m.approve(["yes\r"]);
      expect(asked).toBe(1);
      expect(out).toContain('"everySec": 3600');
      expect(m.stored()).toEqual(["item-1 approved"]);
      expect(approvedText(m.state, one)).toBe(one.payload);
    }
    writeFileSync(m.copy("item-1"), "x");
    await m.approve(["no\r"]);
    expect([m.stored(), m.decisions().at(-1)![1].state]).toEqual([["item-1 removed"], "rejected"]);
  });

  test("after its data was deleted on the board, a new yes starts it again", async () => {
    const m = setup(item("item-1", collector));
    await m.approve(["yes\r"]);
    const [{ approvedAt }] = readItems(m.state);
    m.state.writeRun({ device: FAKE.deviceId, sandbox: {}, sources: { reading_list: { blockedSeq: approvedAt } } });
    expect((await m.vindu(["items"])).out).toMatch(/deleted on the board.*vindu approve reading-list/);
    const { asked, out } = await m.approve(["yes\r"]);
    expect([asked, readItems(m.state)[0].approvedAt > approvedAt]).toEqual([1, true]);
    expect(out).toContain("Its data was deleted on the board since.");
    expect((await m.approve([])).asked).toBe(0);
  });

  test("preview says that it does not show collectors", async () => {
    const m = setup(item("item-1", collector));
    m.state.writeConfig({ ...m.state.config(), sources: { machine: { on: true, onSeq: 1, content: false } } });
    expect((await m.vindu(["preview"])).out).not.toContain("Not shown here");
    store(m.state, m.server.items[0], 1);
    expect((await m.vindu(["preview"])).out).toContain("Not shown here: the collectors");
  });

  test("without a terminal it refuses, also with a yes on standard input, and there is no option that skips the question", async () => {
    const m = setup(item("item-1", collector));
    const { code, out } = await m.vindu(["approve"], "yes\nyes\n");
    expect([code, m.stored(), m.server.requests]).toEqual([1, [], []]);
    expect(out).toContain("terminal");
    for (const option of ["--yes", "-y", "--force"]) expect((await m.approve(["yes\r"], ["reading-list", option])).asked).toBe(0);
    expect(m.stored()).toEqual([]);
  });

  test("a kind that this version does not run here cannot be approved, and status says so", async () => {
    const m = setup(item("item-1", collector), item("item-2", action));
    const { asked, out } = await m.approve(["yes\r"], [], { OFF: "collector" });
    expect([asked, m.stored()]).toEqual([1, ["item-2 approved"]]);
    expect(out).toContain("Collectors do not run on this system");
    m.state.writeRun({ sandbox: {}, sources: {} });
    expect((await m.vindu(["status"], "", { OFF: "collector" })).out).toContain("Collectors do not run on this system");
    expect((await m.vindu(["status"])).out).not.toContain("do not run on this system");
  });

  test("before pairing, and without an answer, it says what to do", async () => {
    const m = setup();
    m.listener.stop(true);
    expect((await m.approve([])).out).toContain("could not be reached");
    m.state.writeConfig({ server: "http://localhost:1", sources: {} });
    const { code, out } = await m.approve([]);
    expect([code, out]).toEqual([1, expect.stringContaining("vindu pair")]);
  });
});

describe("pairing again", () => {
  test("with the same account: names each collector that goes on, with what stops it, and status names it too", async () => {
    const m = setup();
    const two = item("item-2", { ...collector, name: "books-sold", output: [{ key: "books_sold.x", type: "series" }] });
    const three = item("item-3", { ...collector, name: "old-list", output: [{ key: "old_list.x", type: "series" }] });
    for (const one of [item("item-1", collector), two, three, item("item-4", action)]) store(m.state, one, 5);
    writeFileSync(m.copy("item-2"), "x"); // does not run
    m.state.writeRun({ device: FAKE.deviceId, sandbox: {}, sources: { old_list: { blockedSeq: 5 } } }); // nor this one
    m.server.pairing = [{ status: "confirmed", deviceId: "device-2", name: "other", email: FAKE.email, accountId: FAKE.accountId, tokens: { main: FAKE.main, deep: FAKE.deep } }];
    const { code, out } = await m.vindu(["pair", "--server", m.listener.url.origin]);
    expect(code).toBe(0);
    expect(out).toContain("Turned on: reading-list. Nothing else is sent until you type it here.");
    expect(out).toContain("You approved reading-list before, and that counts for this board too. To stop it: vindu remove reading-list\n");
    for (const name of ["books-sold", "old-list", "backup-now"]) expect(out).not.toContain(name);

    const status = (await m.vindu(["status"])).out;
    expect(status).toMatch(/^Approved: +reading-list, backup-now\. To see all: vindu items$/m);
    await m.vindu(["remove", "reading-list"]);
    expect((await m.vindu(["pair", "--server", m.listener.url.origin])).out).toContain("Turned on: nothing yet.");
  });

  test("with another account: no yes is left, no copy, and the new board hears of none", async () => {
    const m = setup();
    for (const [i, one] of [collector, { ...collector, name: "old-list", output: [{ key: "old_list.x", type: "series" }] }, action].entries()) store(m.state, item(`item-${i}`, one), 5);
    await m.vindu(["remove", "old-list"]); // the board does not know it yet
    m.server.pairing = [{ status: "confirmed", deviceId: "device-2", name: "other", email: "other@example.com", accountId: "account-2", tokens: { main: FAKE.main, deep: FAKE.deep } }];
    const { code, out } = await m.vindu(["pair", "--server", m.listener.url.origin]);
    expect(code).toBe(0);
    expect(out).toContain("Turned on: nothing yet.");
    expect(out).toContain("Deleted here: reading-list, backup-now. You approved them for the other board. To see what this one asks for: vindu approve\n");
    expect(out).not.toContain("old-list");
    expect(modes(m.home).filter((line) => line.startsWith("items"))).toEqual([]);
  });

  test("while a question is open: a yes for the board before stores nothing", async () => {
    const m = setup(item("item-1", collector));
    m.server.onRequest = ({ method }) => method === "POST" && m.state.writeConfig({ ...m.state.config(), device: { id: "device-2", name: "other", email: "other@example.com" } });
    const { code, out } = await m.approve(["yes\r"]);
    expect([code, m.stored()]).toEqual([1, []]);
    expect(out).toContain("was connected again in the meantime");
  });

  /** The machine belongs to another account from now on, which has approved an item of the same name. */
  function connectAgain({ state }: ReturnType<typeof setup>) {
    const config = { ...state.config(), device: { id: "device-2", name: "other", email: "other@example.com", accountId: "account-2" } };
    state.writeConfig(config);
    const { id, kind, name, sha256, payload } = item("item-9", { ...collector, version: 9 });
    state.writeItem({ id, kind, name, sha256, approvedAt: 5, account: accountOf(config)!, state: "approved" }, Buffer.from(payload));
  }

  test("while a question is open: a no for the board before leaves the item of the new one", async () => {
    const m = setup(item("item-1", collector));
    await m.approve(["yes\r"]);
    writeFileSync(m.copy("item-1"), "x"); // so it is asked about again
    m.server.onRequest = ({ method }) => method === "POST" && connectAgain(m);
    expect((await m.approve(["no\r"])).asked).toBe(1);
    expect([m.stored(), existsSync(m.copy("item-9"))]).toEqual([["item-9 approved"], true]);
  });

  test("while a question is open: a yes counts for no other server, also when that one gave the machine the same id", async () => {
    const m = setup(item("item-1", collector));
    m.server.onRequest = ({ method }) => method === "POST" && m.state.writeConfig({ ...m.state.config(), server: "https://other.example.com" });
    const { code, out } = await m.approve(["yes\r"]);
    expect([code, existsSync(m.copy("item-1"))]).toEqual([1, false]);
    expect(out).toContain("was connected again in the meantime");
  });

  // Two windows of the same account
  test("while a question is open: a no takes back that item, also when another window said yes to it, and no other of its name", async () => {
    const [one, two] = [item("item-1", collector), item("item-2", { ...collector, version: 2 })];
    for (const [approved, left] of [[one, ["item-1 removed"]], [two, ["item-2 approved"]]] as const) {
      const m = setup(one);
      if (approved === two) {
        await m.approve(["yes\r"]);
        writeFileSync(m.copy("item-1"), "x"); // so it is asked about again
      }
      m.server.onRequest = ({ method }) => method === "POST" && store(m.state, approved, 9);
      expect((await m.approve(["no\r"])).asked).toBe(1);
      expect(m.stored()).toEqual([...left]);
    }
  });

  // What a program leaves that ended between storing the yes and its second look at the settings
  test("a yes for the board before, stored after the settings of the new one, counts for nothing", async () => {
    const one = item("item-1", collector);
    const m = setup(one, item("item-9", { ...collector, version: 9 }));
    await m.approve(["yes\r"], ["reading-list"]);
    m.state.forgetItem("item-9");
    const left = readFileSync(join(m.home, ".vindu/items/item-1.json"));
    connectAgain(m);
    writeFileSync(join(m.home, ".vindu/items/item-1.json"), left);
    expect(m.stored()).toEqual(["item-9 approved"]);
    expect((await m.vindu(["items"])).out.match(/reading-list/g)).toHaveLength(1);
    expect((await m.vindu(["status"])).out).toMatch(/^Approved: +reading-list\. /m);
    await m.vindu(["remove", "reading-list"]);
    expect([m.stored(), (await m.vindu(["remove", "reading-list"])).code]).toEqual([["item-9 removed"], 1]);
    expect(readFileSync(join(m.home, ".vindu/items/item-1.json"))).toEqual(left);
  });

  test("a yes that 0.1.0 or 0.1.1 stored names no account: it is asked again, and the new one counts", async () => {
    const one = item("item-1", collector);
    const m = setup(one);
    await m.approve(["yes\r"]);
    const file = join(m.home, ".vindu/items/item-1.json");
    const { account, ...old } = JSON.parse(readFileSync(file, "utf8"));
    expect(account).toBe(`${FAKE.email} (${FAKE.accountId}) at ${m.listener.url.origin}`);
    writeFileSync(file, JSON.stringify(old));
    expect(m.stored()).toEqual([]);
    expect((await m.vindu(["items"])).out).toContain("No collector and no action is approved on this machine.");
    const { asked, out } = await m.approve(["yes\r"]);
    expect([asked, m.stored()]).toEqual([1, ["item-1 approved"]]);
    expect(out).not.toContain("You approved this text before");
  });

  // The two commands at the same time: one is held right before it writes a file, and the other runs from its start to its end.
  for (const [held, file] of [["pair", "tokens.json"], ["approve", "items/item-1.txt"], ["approve", "items/item-1.json"]] as const)
    test(`with another account, while ${held} is about to write ${file}: no yes for the board before is left`, async () => {
      const m = setup(item("item-1", collector));
      m.server.pairing = [{ status: "confirmed", deviceId: "device-2", name: "other", email: "other@example.com", accountId: "account-2", tokens: { main: FAKE.main, deep: FAKE.deep } }];
      const both = {
        pair: (more = {}) => m.vindu(["pair", "--server", m.listener.url.origin], "", more),
        approve: (more = {}) => m.approve(["yes\r"], [], more),
      };
      const first = both[held]({ HOLD: file });
      for (const end = Date.now() + 30_000; !existsSync(join(m.home, "held")); await Bun.sleep(20)) if (Date.now() > end) throw new Error(`${held} never came to ${file}`);
      const second = await both[held === "pair" ? "approve" : "pair"]();
      if (held === "pair") expect([second.code, m.stored()], "the yes was for the board that is still connected").toEqual([0, ["item-1 approved"]]);
      writeFileSync(join(m.home, "go on"), "");
      const { code, out } = await first;
      expect(m.state.config().device?.id).toBe("device-2");
      expect([m.stored(), existsSync(m.copy("item-1"))]).toEqual([[], false]);
      expect([code, second.code]).toEqual(held === "pair" ? [0, 0] : [1, 0]);
      if (held === "approve") expect(out).toContain("so nothing was stored");
    });
});

describe("items and remove", () => {
  test("lists kind, state and last run, and what to type for a changed one", async () => {
    const m = setup(item("item-1", collector), item("item-2", action));
    expect((await m.vindu(["items"])).out).toContain("vindu approve");
    await m.approve(["yes\r", "yes\r"]);
    m.state.writeRun({ device: FAKE.deviceId, sandbox: {}, sources: { reading_list: { lastRun: 1_798_000_000, reason: "The collector ended with exit code 1." } } });
    const { out } = await m.vindu(["items"]);
    expect(out).toMatch(/reading-list +collector +approved +last run .*2026.*exit code 1/);
    expect(out).toMatch(/backup-now +action +approved/);
    writeFileSync(m.copy("item-1"), "x");
    expect((await m.vindu(["items"])).out).toMatch(/reading-list +collector +changed .*vindu approve reading-list/);
  });

  test("status says in one sentence why items are off", async () => {
    const m = setup();
    expect((await m.vindu(["status"])).out).toMatch(/Items: +off\. .*sandbox/);
    m.state.writeRun({ sandbox: { problem: "The made-up sandbox is missing." }, sources: {} });
    expect((await m.vindu(["status"])).out).toMatch(/Items: +off\. The made-up sandbox is missing\./);
    m.state.writeRun({ sandbox: {}, sources: {} });
    expect((await m.vindu(["status"])).out).toMatch(/Items: +on$/m);
  });

  test("remove deletes the copy, keeps the word for the server, and approve does not offer it again", async () => {
    const m = setup(item("item-1", collector));
    await m.approve(["yes\r"]);
    m.server.items[0].state = "approved";
    expect((await m.vindu(["remove", "reading-list"])).code).toBe(0);
    expect([m.stored(), existsSync(m.copy("item-1"))]).toEqual([["item-1 removed"], false]);
    expect((await m.approve(["yes\r"])).asked).toBe(0);
    for (const args of [["remove", "reading-list"], ["remove", "nope"]]) expect((await m.vindu(args)).code).toBe(1);
    for (const args of [["remove"], ["remove", "a", "b"], ["items", "x"], ["approve", "a", "b"]]) expect((await m.vindu(args)).code).toBe(2);
  });
});
