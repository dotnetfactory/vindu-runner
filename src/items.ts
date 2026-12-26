// Collectors and actions that AI wrote: what the owner of this machine approved here, and how he does it.
// The hash covers the exact bytes that came from the server, and those bytes are what is shown, stored and run. So the text
// is never read and written again.
// Limit: another program of the same user can change the files in ~/.vindu, the hash too. The check finds an accident or
// half a file, not such a program.
import { homedir } from "node:os";
import { Client, explain, isOk } from "./client";
import { BUILT_IN_SOURCES, isKey, isName, isUnit, LIMITS, splitItem, type Item, type ItemKind, type ItemReport, type Manifest } from "./protocol";
import { isShipped } from "./sandbox";
import { folderProblem, mayCall } from "./sandbox/deny";
import { realClock } from "./schedule";
import type { Where } from "./sources/folders";
import { accountOf, type ItemRecord, type RunState, type Secrets, type State } from "./state";

const hashOf = (bytes: Buffer) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** The first part of each key of a collector. */
export const sourceNameOf = (name: string) => name.replaceAll("-", "_");

export const NOT_SHIPPED: Record<ItemKind, string> = {
  collector: "Collectors do not run on this system in this version of vindu.",
  action: "Actions do not run on this system in this version of vindu.",
};

// --- What is approved here ---

export type LocalItem = Omit<ItemRecord, "state"> & { state: ItemReport["state"]; manifest?: Manifest };

/** The approved text, or undefined when the copy here is lost or another one. Ask again right before each run. */
export function approvedText(state: State, { id, sha256 }: Pick<ItemRecord, "id" | "sha256">): string | undefined {
  const copy = state.itemCopy(id);
  return copy && hashOf(copy) === sha256 ? copy.toString() : undefined;
}

/** Every item of this account with its state at this moment. `manifest` only for an approved one. */
export function readItems(state: State, account = accountOf(state.config())): LocalItem[] {
  return state.itemRecords(account).map((record) => {
    if (record.state === "removed") return record;
    if (!isShipped(record.kind)) return { ...record, state: "unavailable" };
    const text = approvedText(state, record);
    if (text === undefined) return { ...record, state: "changed" };
    const checked = checkItem(text, record); // a newer version of the runner can have a stricter rule or a new source
    return "problem" in checked ? { ...record, state: "unavailable" } : { ...record, manifest: checked.manifest };
  });
}

/** The data of this collector was deleted on the board since its yes. Only a new yes lets data in again. */
export const isDeleted = ({ kind, name, approvedAt }: Pick<ItemRecord, "kind" | "name" | "approvedAt">, { sources }: RunState) => kind === "collector" && (sources[sourceNameOf(name)]?.blockedSeq ?? -1) >= approvedAt;

/** Those that go on without another yes, also after pairing again with the same account. */
export function activeItems(state: State, account?: string): LocalItem[] {
  const now = state.run();
  return readItems(state, account).filter((item) => item.state === "approved" && !isDeleted(item, now));
}

/** `account` is the one whose board the text came from. The machine can be connected to another one by now. */
export function storeApproved(state: State, account: string, { id, kind, name, payload, sha256 }: Item, seconds: number) {
  const same = state.itemRecords(account).filter((r) => r.name === name);
  // First, so a crash in between leaves none rather than two.
  for (const old of same) if (old.id !== id && old.state === "approved") state.forgetItem(old.id);
  const approvedAt = Math.max(seconds, ...same.map((r) => r.approvedAt + 1));
  state.writeItem({ account, id, kind, name, sha256, approvedAt, state: "approved" }, Buffer.from(payload));
}

/** Stops the items of this account with this name or this id, and deletes their copies. The record stays until the server knows. False when there is none. */
export function removeHere(state: State, account: string | undefined, { id, name }: { id: string; name?: undefined } | { name: string; id?: undefined }): boolean {
  const records = state.itemRecords(account).filter((r) => (r.id === id || r.name === name) && r.state === "approved");
  for (const record of records) state.writeItem({ ...record, state: "removed" });
  return records.length > 0;
}

// --- Checks ---

const KIND_FIELDS: Record<ItemKind, string> = {
  collector: "everySec,hosts,kind,name,output,read,secrets,version",
  action: "hosts,kind,name,output,read,secrets,version",
};
const fieldsOf = (value: object) => Object.keys(value).sort().join();
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isListOf = (value: unknown, isRight: (one: any) => boolean) => Array.isArray(value) && value.every(isRight);
const isText = (value: unknown) => typeof value === "string";

/**
 * The parts of an item, or what is wrong with its manifest, by the rules of the API contract. `problem` is a sentence
 * without its name, and never repeats a text of the item. checkPlaces() has the rules that depend on this machine.
 */
export function checkItem(text: string, { kind, name }: { kind: ItemKind; name: string }): { manifest: Manifest; code: string } | { problem: string } {
  const parts = splitItem(text);
  let manifest: any;
  try {
    manifest = JSON.parse(parts?.manifest ?? "");
  } catch {}
  if (!parts || !isObject(manifest)) return { problem: "it has no manifest that can be read." };
  if (fieldsOf(manifest) !== KIND_FIELDS[kind]) return { problem: "its manifest has a field too many or too few." };

  const { version, everySec, read, hosts, secrets, output } = manifest;
  const prefix = `${sourceNameOf(name)}.`;
  const isOutput = (one: unknown) =>
    isObject(one) && ["key,type", "key,type,unit"].includes(fieldsOf(one)) && isKey(one.key) && one.key.startsWith(prefix) && (one.type === "series" || one.type === "latest") && (one.unit === undefined || isUnit(one.unit));
  const isRight: Record<string, boolean> = {
    kind: manifest.kind === kind,
    name: manifest.name === name && isName(name),
    version: Number.isInteger(version) && (version as number) >= 1,
    ...(kind === "action"
      ? Object.fromEntries(Object.entries({ read, hosts, secrets, output }).map(([field, list]) => [field, Array.isArray(list) && !list.length]))
      : {
          everySec: Number.isSafeInteger(everySec) && (everySec as number) >= LIMITS.collectorMinEverySec,
          read: isListOf(read, isText),
          hosts: isListOf(hosts, (host) => isText(host) && mayCall(host)),
          secrets: isListOf(secrets, (secret) => isText(secret) && /^[A-Z][A-Z0-9_]*$/.test(secret)),
          output: isListOf(output, isOutput) && (output as { key: string }[]).length > 0 && new Set((output as { key: string }[]).map(({ key }) => key)).size === (output as unknown[]).length,
        }),
  };
  const wrong = Object.keys(isRight).filter((field) => !isRight[field]);
  if (wrong.length) return { problem: `"${wrong.join('", "')}" in its manifest breaks a rule.` };
  if (kind === "collector" && BUILT_IN_SOURCES.includes(sourceNameOf(name))) return { problem: "it has the name of a source that is built in." };
  return { manifest: manifest as Manifest, code: parts.code };
}

/** What is missing or refused on this machine, as a sentence. */
export function checkPlaces({ read, secrets }: Manifest, here: Where & { secrets: Secrets }): string | undefined {
  for (const folder of read) {
    const problem = folderProblem(folder, here);
    if (problem) return `${visible(folder) || "An empty text"} ${problem}`;
  }
  const missing = secrets.filter((secret) => !Object.hasOwn(here.secrets, secret));
  if (missing.length) return `It needs a key that is not on this machine. Type: ${missing.map((secret) => `vindu secret set ${secret}`).join(", then ")}`;
}

// --- vindu approve ---

/** Each character that a person cannot see, or that changes what a terminal shows, as a code such as \u{202E}. The board shows the same codes. */
export const visible = (text: string) =>
  text.replace(/(?![ \t\n])[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu, (character) => `\\u{${character.codePointAt(0)!.toString(16).toUpperCase()}}`);

function interval(seconds: number) {
  const [size, unit] = ([[86_400, "day"], [3_600, "hour"], [60, "minute"]] as const).find(([size]) => seconds % size === 0) ?? [1, "second"];
  return seconds === size ? `every ${unit}` : `every ${seconds / size} ${unit}s`;
}

/** What a yes allows, in the runner's own words. It stands after the text, so nothing in the text can come after it. */
function meaning(manifest: Manifest): string {
  if (manifest.kind === "action") return "This command runs as you, outside the sandbox: it can do everything that you can do on this machine.";
  const { read, hosts, secrets, output, everySec } = manifest;
  const list = (texts: string[]) => texts.map(visible).join(", ") || "none";
  return [
    `This collector runs ${interval(everySec)}.`,
    `  Folders it can read:  ${list(read)}`,
    `  Hosts it can call:    ${list(hosts)}`,
    `  Secrets it gets:      ${list(secrets)}`,
    `  Sends to your board:  ${list(output.map(({ key }) => key))}`,
    ...(hosts.length ? ["Each host listed here can receive anything this collector reads."] : []),
  ].join("\n");
}

const say = (text: string) => console.log(text);
const seconds = () => Math.floor(Date.now() / 1000);

/** Shows each item that waits for an answer, one at a time, and asks. Gives the exit code: 1 when one of them could not be asked or stored. */
export async function approve(state: State, wanted?: string): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Type `vindu approve` yourself in a terminal: it shows a text to read and asks a question.");
  const config = state.config();
  const token = state.tokensOf(config)?.main;
  if (!config.device || !token) throw new Error("This machine is not connected to a board. Type `vindu pair`.");
  const account = accountOf(config)!;
  const client = new Client(config.server, realClock);
  const { status, body } = await client.call("GET", "/runner/items", { token });
  if (status !== 200 || !Array.isArray(body)) throw new Error(explain({ status: status === 200 ? 0 : status }));

  const here = new Map(readItems(state, account).map((item) => [item.id, item]));
  const now = state.run();
  const waits = ({ id }: Item) => {
    const item = here.get(id);
    return !item || item.state === "changed" || (item.state !== "removed" && isDeleted(item, now));
  };
  const items = (body as Item[]).filter((item) => isItem(item) && waits(item) && (wanted === undefined || item.name === wanted));
  const strange = body.filter((item) => !isItem(item)).length;
  if (strange) say(`vindu sent ${strange === 1 ? "an item" : `${strange} items`} that this version cannot read. Check for a newer version of the runner.`);
  if (!items.length) say(wanted === undefined ? "Nothing waits for your answer." : `Nothing with the name ${visible(wanted)} waits for your answer.`);

  let failed = strange > 0 || (wanted !== undefined && !items.length);
  for (const item of items) if (!(await ask(item))) failed = true;
  return failed ? 1 : 0;

  /** False when the item could not be asked about or stored. */
  async function ask(item: Item): Promise<boolean> {
    const { id, kind, name, payload, sha256 } = item;
    const older = activeItems(state, account).some((item) => item.name === name && item.id !== id);
    const goesOn = older ? ` The one you approved before goes on. To stop it: vindu remove ${name}` : "";
    const refuse = (why: string) => (say(`${name} was refused: ${why}\nNothing was asked, so it does not run.${goesOn}`), false);
    if (!isShipped(kind)) return refuse(NOT_SHIPPED[kind]);
    // Half a character has no bytes of its own: what is stored would not be what was shown.
    if (!payload.isWellFormed() || hashOf(Buffer.from(payload)) !== sha256) return refuse("the text is not the one that the board has the checksum of.");
    const checked = checkItem(payload, item);
    if ("problem" in checked) return refuse(checked.problem);
    if (state.itemRecords(account).some((r) => r.name === name && r.kind !== kind && r.state === "approved")) return refuse(`${kind === "action" ? "a collector" : "an action"} with this name is approved here. To remove that one: vindu remove ${name}`);
    const problem = checkPlaces(checked.manifest, { home: homedir(), platform: process.platform, secrets: state.secrets() });
    if (problem) return refuse(problem);

    say(`\n--- ${name}, ${kind === "action" ? "an action" : "a collector"}. The whole text: ---\n${visible(payload)}\n--- End of ${name} ---\n`);
    if (here.has(id)) say(`You approved this text before. ${here.get(id)!.state === "changed" ? "The copy on this machine was changed or lost." : "Its data was deleted on the board since."}`);
    say(meaning(checked.manifest));
    dropTyped();
    const answer = prompt(`Run ${name} on this machine? Type yes or no:`);
    if (answer === "yes") return decide(item);
    if (answer !== "no" && answer !== "n") return say(`That was not a yes. ${name} still waits for your answer.`), true;
    const told = await client.call("POST", `/runner/items/${id}`, { token, body: { sha256, state: "rejected" } });
    // Approved once, here or in another window meanwhile: the next report tells the board, also when this call did not
    const wasApproved = removeHere(state, account, { id });
    const it = older ? `This new version of ${name}` : name;
    if (isOk(told)) return say(`${it} will not run.${goesOn}`), true;
    return say(`${it} does not run.${goesOn}\nThe board does not know your answer yet: ${explain(told)}`), wasApproved;
  }

  async function decide(item: Item): Promise<boolean> {
    const { id, name, sha256 } = item;
    const answer = await client.call("POST", `/runner/items/${id}`, { token, body: { sha256, state: "approved" } });
    if (answer.status === 409) return say(`${name} was changed or removed on the board in the meantime, so nothing was stored. Look again: vindu approve ${name}`), false;
    if (answer.status >= 400 && answer.status < 500) return say(`${name} was not approved. ${explain(answer)}`), false;
    const isOther = () => (state.config().device?.id !== config.device!.id || accountOf(state.config()) !== account) && (say(`This machine was connected again in the meantime, so nothing was stored. Look again: vindu approve`), true);
    if (isOther()) return false;
    storeApproved(state, account, item, seconds());
    // `vindu pair` writes its settings and then deletes what is stored. So what it did not delete was stored after its settings, and is seen here.
    // When this program ends before that, the yes stays there and counts for nothing: it names the account it was given for
    if (isOther()) return state.forgetItem(id), false;
    say(`${name} is approved.${isOk(answer) ? "" : " The board hears of it when the runner reaches it."}`);
    const problem = now.sandbox?.problem;
    if (problem) say(`It does not run yet: ${problem}`);
    return true;
  }
}

/** A yes from before the question is no answer to it, such as one pasted together with the command. */
const dropTyped = () => void Bun.spawnSync(["sh", "-c", 'was=$(stty -g) && stty -icanon min 0 time 0 && cat >/dev/null; stty "$was"'], { stdin: "inherit" });

/** The id becomes the name of a file. */
const isItem = (item: any): item is Item =>
  isObject(item) && isText(item.id) && /^[a-z0-9-]{1,64}$/.test(item.id as string) && (item.kind === "collector" || item.kind === "action") && isName(item.name) && isText(item.payload) && isText(item.sha256);
