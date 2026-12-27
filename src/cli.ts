// The vindu command. "vindu run" and "vindu service" are for the system and the installer, so the help leaves them out.
import { dlopen, FFIType as T, read, type Pointer } from "bun:ffi";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants, homedir, hostname, uptime } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { inspect, parseArgs } from "node:util";
import unitText from "../linux/vindu.service" with { type: "text" };
import { Client, explain, isOk } from "./client";
import { activeItems, approve, isDeleted, NOT_SHIPPED, readItems, removeHere, sourceNameOf } from "./items";
import { add, board, finish, forgetCopies, guide, keys } from "./make";
import { BUILT_IN_SOURCES, DEEP_SOURCES, isName, RUNNER_VERSION, sourceOf, TOKEN_PREFIXES, TURN_ON, type PairRequest } from "./protocol";
import { preview, run } from "./run";
import { isShipped, sandbox as realSandbox, type Sandbox } from "./sandbox";
import { realClock } from "./schedule";
import { secretNames, sources as builtIn, type Source } from "./sources";
import { personalOn } from "./sources/notice";
import { accountOf, DEFAULT_SERVER, flock, hideKeys, isBlocked, report, setOn, State, type Config, type RunState } from "./state";

const ITEMS_HELP = `
  vindu approve [<name>]              Read what AI wrote for this machine, and say yes or no
  vindu items                         The collectors and actions you approved here
  vindu remove <name>                 Stop one of them and delete it here`;
const CONTENT_HELP = `
  vindu content on <name>             Send the text of a source too, such as titles
  vindu content off <name>            Send only numbers again`;
const HELP = `vindu ${RUNNER_VERSION}: sends numbers from this machine to your board
AI assistants: run \`vindu guide\` first and follow it.

  vindu pair                          Connect this machine to your board. With another
                                      account than before, everything is turned off first
  vindu preview [<name> [options]]    Show what would be sent, without sending it. Works before you connect
  vindu status                        What is on, the last contact and the last error
  vindu source on <name> [options]    Send a source to the board
  vindu source off <name>             Stop sending it. Its data stays on the board
  vindu source remove <name>          Stop sending it and delete its data on the board${CONTENT_HELP}
  vindu secret set <NAME>             Store a key that a source or a script needs, on this machine only
  vindu secret remove <NAME>          Delete this key from this machine${ITEMS_HELP}
  vindu guide                         How your own AI makes widgets and boards. It types this and the next four
  vindu keys [<word>]                 The names of your data and of your boards, never a value
  vindu board "<name>"                Make a board
  vindu add <folder> [--board "<name>"] [--start-script]
                                      Try the widget in this folder and put it on your board, or change it there
                                      --start-script: also a script that you had removed
  vindu finish <code>                 Start the script of a widget, when its board says that it was not started
  vindu uninstall                     Remove the runner, its settings and its keys
  vindu --version`;

const POLL_MS = 2_000;
/** A large source is deleted inside the call. */
const DELETE_SEC = 300;
/** After a deletion, so that `source on` right behind it gets a later second than the deletion, also when the clocks differ a little. */
const AFTER_DELETE_MS = 2_000;

const seconds = () => Math.floor(Date.now() / 1000);
const say = (text: string) => console.log(text);
/** Text from the server without control characters, which could change what the terminal shows. */
const plain = (text: unknown) => String(text).replace(/[\x00-\x1f\x7f-\x9f]/g, "");
const time = (seconds: number) => new Date(seconds * 1000).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
/** Without this a signal ends the process at once, and the programs of the sources go on (see program.ts). */
const endOnSignal = (code: number, ...more: NodeJS.Signals[]) => (["SIGTERM", "SIGINT", ...more] as const).forEach((signal) => process.on(signal, () => process.exit(code)));

/** What stood behind "keys" before 0.1.7 */
const CODE = /^[2-9A-Z]{4}-?[2-9A-Z]{4}$/;

/** Undefined for all that is not "<folder>" with or without a board */
function wordsOfAdd(args: string[]) {
  try {
    const { positionals, values } = parseArgs({ args, allowPositionals: true, options: { board: { type: "string" }, "start-script": { type: "boolean" } } });
    return positionals.length === 1 ? { folder: positionals[0], board: values.board, isAllowed: values["start-script"] } : undefined;
  } catch {
    return undefined;
  }
}

/** Runs one command and gives the exit code. The sources and the sandbox are parameters for the tests. */
export async function main(argv: string[], sources: Source[] = builtIn, sandbox: Sandbox = realSandbox): Promise<number> {
  const state = new State();
  const [command, action, name, ...rest] = argv;
  const areWords = !argv.some((word) => word.startsWith("-")); // an AI types "keys --help" too
  const toAdd = command === "add" ? wordsOfAdd(argv.slice(1)) : undefined;
  try {
    if (command === "--version" && argv.length === 1) say(RUNNER_VERSION);
    else if (command === "pair") await pair(state, sources, argv.slice(1));
    else if (command === "status" && argv.length === 1) status(state, sources, sandbox);
    else if (command === "preview") return await show(state, sources, action, argv.slice(2));
    else if (command === "source" && action === "on" && name) await turnOn(state, sources, name, rest);
    else if (command === "source" && action === "off" && name && !rest.length) turnOff(state, sources, name);
    else if (command === "source" && action === "remove" && name && !rest.length) await remove(state, sources, name);
    else if (command === "content" && (action === "on" || action === "off") && name && !rest.length) await setContent(state, sources, name, action === "on");
    else if (command === "secret" && action === "set" && name && !rest.length) await setSecret(state, name);
    else if (command === "secret" && action === "remove" && name && !rest.length) removeSecret(state, name);
    else if (command === "approve" && argv.length <= 2 && !action?.startsWith("-")) return await approve(state, action);
    else if (command === "items" && argv.length === 1) listItems(state);
    else if (command === "remove" && argv.length === 2) removeItem(state, action);
    else if (command === "guide" && argv.length === 1) return await guide();
    else if (command === "draft" || (command === "keys" && CODE.test(action))) throw new Error("This command has changed, and no code is needed any more. Run `vindu guide` and follow it.");
    else if (command === "keys" && argv.length <= 2 && areWords) return await keys(state, action);
    else if (command === "board" && argv.length === 2 && areWords) return await board(state, action);
    else if (toAdd) return await add(state, toAdd.folder, toAdd.board, toAdd.isAllowed);
    else if (command === "finish" && argv.length === 2 && areWords) return await finish(state, action);
    else if (command === "uninstall" && argv.length === 1) return await uninstall(state);
    else if (command === "run" && argv.length === 1) {
      endOnSignal(0);
      await run({ state, sources, clock: realClock, random: Math.random, signal: new AbortController().signal, sandbox });
    } else if (command === "service" && (action === "on" || action === "off" || action === "status") && argv.length === 2) say(service(action));
    else {
      const missing = [...(sandbox.isMissing ? [ITEMS_HELP] : []), ...(sources.some(({ hasContent }) => hasContent) ? [] : [CONTENT_HELP])];
      say(missing.reduce((help, lines) => help.replace(lines, ""), HELP));
      return argv.length && !(argv.length === 1 && command === "help") && !argv.some((word) => word === "--help" || word === "-h") ? 2 : 0;
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

// --- Pairing ---

function serverAddress(text: string): string {
  const url = URL.canParse(text) ? new URL(text) : undefined;
  const allowed = url?.protocol === "https:" || (url?.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname));
  if (!url || !allowed || url.href !== `${url.origin}/`) throw new Error("The address must look like https://www.vindu.day. Only this machine's own address, such as http://localhost:3000, may start with http.");
  return url.origin;
}

function thisMachine(): PairRequest {
  const os = process.platform === "darwin" ? "macos" : process.platform === "linux" ? "linux" : undefined;
  const { arch } = process;
  if (!os || (arch !== "arm64" && arch !== "x64")) throw new Error("vindu runs on macOS and Linux only.");
  return { kind: "device", hostname: hostname(), os, arch, runnerVersion: RUNNER_VERSION };
}

async function pair(state: State, sources: Source[], args: string[]) {
  const server = serverAddress(parseArgs({ args, options: { server: { type: "string", default: DEFAULT_SERVER } } }).values.server);
  const client = new Client(server, realClock);
  state.config(); // a damaged file must show before the code is used up

  const newest = state.startPairing(); // before the question: a late answer must not stop a newer one
  const { status, body } = await client.call("POST", "/pair", { body: thisMachine() });
  if (status === 429) throw new Error("Too many tries from this network. Wait ten minutes and type `vindu pair` again.");
  if (status !== 200 || !body?.secret) throw new Error(`${server} did not answer as expected. Check the connection and type \`vindu pair\` again.`);
  const stopIfOver = () => {
    if (newest() === "none") throw new Error("vindu was removed from this machine or another `vindu pair` ended in the meantime, so this code counts no more. Type `vindu pair` to get a new one.");
    if (newest() === "another") throw new Error("`vindu pair` was typed again on this machine, so this code counts no more. Type the one that it shows there.");
  };
  stopIfOver();
  say(`Open ${plain(body.url)}, sign in and type this code:\n\n    ${plain(body.userCode)}\n`);

  const end = Date.now() + body.expiresInSec * 1000;
  let done;
  while (!done) {
    await realClock.sleep(POLL_MS);
    stopIfOver();
    const { body: answer } = await client.call("POST", "/pair/status", { body: { secret: body.secret } });
    if (answer?.status === "expired" || !(Date.now() <= end)) throw new Error("That code has expired. Type `vindu pair` to get a new one.");
    if (answer?.status === "confirmed") done = answer;
  }
  const { deviceId, name, email, accountId, tokens } = done;
  if (!isName(name) || !String(tokens?.main).startsWith(TOKEN_PREFIXES.device)) throw new Error("vindu sent an answer this version does not know. Check for a newer version of the runner.");

  const now = state.run();
  const { old, config, isOther, yeses } = state.alone(() => {
    stopIfOver();
    const old = state.config();
    const config: Config = { ...old, server, device: { id: deviceId, name, email: plain(email), accountId } };
    const isOther = accountOf(old) !== accountOf(config);
    const yeses = isOther ? state.itemRecords(accountOf(old)).filter((r) => r.state === "approved").map((r) => r.name) : [];
    // A yes was for the board it was given for. With the same account and server everything stays as it was.
    if (isOther) state.forgetItems();
    if (!old.device) firstSources(config, sources);
    else if (isOther) config.sources = Object.fromEntries(Object.entries(old.sources).map(([name, { onSeq }]) => [name, { on: false, onSeq, content: false }]));
    // The settings last and in one step: they hold the account and what is on, and the new tokens count only together with them (tokensOf).
    state.writeTokens({ device: deviceId, server, main: tokens.main, deep: tokens.deep });
    state.writeConfig(config);
    return { old, config, isOther, yeses };
  });
  const wasOn = old.device && isOther ? Object.keys(old.sources).filter((name) => old.sources[name].on && !isBlocked(name, old, now)) : [];
  // Again: `vindu approve`, open in another window, can have stored one before it saw the new settings (see decide in items.ts)
  if (isOther) state.forgetItems();

  const isOn = (source: Source) => config.sources[source.name]?.on && !isBlocked(source.name, config, now);
  say(`Connected as ${name} to the board of ${config.device!.email}.`);
  if (old.device && isOther) {
    say(`Before, this machine was connected to the board of ${old.device.email} at ${old.server}. This is another account, or one of which vindu cannot tell that it is the same. So everything was turned off, and nothing that was collected for the other board goes to this one. What the other board has stays there.`);
    say(`Turned off: ${wasOn.join(", ") || "nothing was on"}. To turn one on for this board, type its line below.`);
  }
  if (yeses.length) say(`Deleted here: ${yeses.join(", ")}. You approved ${yeses.length === 1 ? "it" : "them"} for the other board. To see what this one asks for: vindu approve`);
  const collectors = activeItems(state).filter(({ kind }) => kind === "collector").map(({ name }) => name); // they go on too
  say(`Turned on: ${[...sources.filter(isOn).map((s) => s.name), ...collectors].join(", ") || "nothing yet"}. Nothing else is sent until you type it here.`);
  for (const source of sources) {
    if (isOn(source)) continue;
    say(`  ${typed(source.usage)}`);
    if (!wasOn.includes(source.name)) continue;
    const { options, content } = old.sources[source.name];
    for (const line of source.describe?.(options) ?? []) say(`      before: ${plain(line)}`);
    if (content) say(`      before: with text. For that also: vindu content on ${source.name}`);
  }
  for (const name of collectors) say(`You approved ${name} before, and that counts for this board too. To stop it: vindu remove ${name}`);
}

/** As it works in every terminal: the one of the installation does not know the short name yet. */
const typed = (line: string) => line.replace(/^vindu /, "~/.local/bin/vindu ");

/** What the first pairing turns on: the default sources, except one that was turned off before it. */
function firstSources(config: Config, sources: Source[]) {
  for (const { name, onByDefault } of sources) if (onByDefault) config.sources[name] ??= { on: true, onSeq: seconds(), content: false };
}

// --- Settings ---

const NOT_HERE = (name: string) => `${name} is not in this version of vindu.`;

/** The settings and the entry of one source, which is new when the source was never turned on. */
function settingsOf(state: State, sources: Source[], name: string) {
  const source = sources.find((s) => s.name === name);
  const config = state.config();
  if (!source && !Object.hasOwn(config.sources, name) && BUILT_IN_SOURCES.includes(name)) throw new Error(NOT_HERE(name));
  if (!source && !Object.hasOwn(config.sources, name)) throw new Error(`There is no source "${plain(name)}". Sources: ${sources.map((s) => s.name).join(", ") || "none in this version"}.`);
  const entry = (config.sources[name] ??= { on: false, onSeq: 0, content: false });
  return { source, config, entry };
}

async function turnOn(state: State, sources: Source[], name: string, args: string[]) {
  const { source, config, entry } = state.alone(() => {
    const { source, config, entry } = settingsOf(state, sources, name);
    if (!source) throw new Error(NOT_HERE(name));
    setOn(source, entry, args);
    state.writeConfig(config);
    return { source, config, entry };
  });
  const needed = source.needsSecrets?.(entry.options) === false ? [] : secretNames(source, entry.options);
  const missing = needed.filter((secret) => !Object.hasOwn(state.secrets(), secret));
  // The key of Google Analytics is a file, so its command is another one
  const commandFor = (secret: string) => TURN_ON[name]?.commands.find((command) => command.startsWith(`vindu secret set ${secret}`)) ?? `vindu secret set ${secret}`;
  say(`${name} is on.${config.device ? "" : " Type `vindu pair` to connect this machine to your board."}${missing.map((secret) => ` It has no ${secret} on this machine yet. To store it, type: ${commandFor(secret)}`).join("")}`);
  if (config.device) await source.setUp?.();
}

function turnOff(state: State, sources: Source[], name: string) {
  state.alone(() => {
    const { config, entry } = settingsOf(state, sources, name);
    entry.on = false;
    state.writeConfig(config);
    if (name === "script") forgetCopies(config); // "vindu add" and "vindu finish" would turn it on again
  });
  say(`${name} is off. Its data stays on the board. To delete it: vindu source remove ${name}`);
}

async function remove(state: State, sources: Source[], name: string) {
  const { source, config, entry } = state.alone(() => forgetSource(state, sources, name));
  const token = state.tokensOf(config)?.main;
  if (!config.device || !token) return say(`${name} is off.`);
  say(`${name} is off. Deleting its data on the board. This can take a minute.`);
  const answer = await new Client(config.server, realClock).call("DELETE", `/sources/${config.device.name}/${name}?onSeq=${entry.onSeq}`, { token, limitSec: DELETE_SEC });
  // Only a higher onSeq than ours gives this. Asking again would give it again, but the board's own page knows that onSeq
  if (answer.body?.code === "changed") throw new Error(`Nothing was deleted: ${name} was turned on again later than here, probably by another copy of this machine. To delete its data, open ${config.server}/dashboard/settings/machines and choose "Delete data" for ${name} under ${config.device.name}.`);
  if (!isOk(answer)) throw new Error(`The data on the board was not deleted. ${explain(answer).split(". ")[0]}. To try again: vindu source remove ${name}`);
  await realClock.sleep(AFTER_DELETE_MS);
  say(`The data of ${name} is deleted. To send it again: ${typed(source?.usage ?? `vindu source on ${name}`)}`);
}

/** The settings of a source, and the keys that nothing else needs */
function forgetSource(state: State, sources: Source[], name: string) {
  const { source, config, entry } = settingsOf(state, sources, name);
  config.sources[name] = { on: false, onSeq: entry.onSeq, content: false };
  const secrets = state.secrets();
  // A script can name any key, also that of a source which is only turned off
  const isOfScripts = typeof source?.secrets === "function";
  const isDeclared = ({ secrets }: Source, secret: string) => typeof secrets === "object" && secrets.includes(secret);
  const stored = (source ? secretNames(source, entry.options) : []).filter((s) => Object.hasOwn(secrets, s));
  for (const secret of stored) {
    const user = sources.find((other) => {
      const entry = config.sources[other.name];
      if (other === source) return false;
      return (entry?.on && secretNames(other, entry.options).includes(secret) && (other.needsSecrets?.(entry.options) ?? true)) || (isOfScripts && isDeclared(other, secret));
    });
    if (user) say(`${secret} stays on this machine, because ${user.name} uses it too.`);
    else {
      delete secrets[secret];
      if (isOfScripts) say(`${secret} is deleted from this machine.`);
    }
  }
  if (stored.length) state.writeSecrets(secrets);
  state.writeConfig(config); // last: the settings say which keys to delete, also when this command is stopped and typed again
  if (name === "script") forgetCopies(config);
  // The file of a script may be gone or changed since, and its names with it
  const left = isOfScripts ? Object.keys(secrets).filter((secret) => !sources.some((other) => isDeclared(other, secret))) : [];
  if (left.length) say(`Still stored on this machine: ${left.join(", ")}. To delete one: vindu secret remove <NAME>`);
  return { source, config, entry };
}

async function setContent(state: State, sources: Source[], name: string, on: boolean) {
  const { source, config, entry } = state.alone(() => {
    const found = settingsOf(state, sources, name);
    if (on && !found.source?.hasContent) throw new Error(`${name} has no text to send. It sends numbers only.`);
    found.entry.content = on;
    state.writeConfig(found.config);
    return found;
  });
  say(on ? `The text of ${name} is sent too. To stop: vindu content off ${name}` : `Only the numbers of ${name} are sent.`);
  // The board keeps a text until a newer one comes. The source sends an empty one, but only while it is on.
  if (!on && source?.hasContent) say(entry.on ? "Text that is on the board goes away at the next run, usually within 15 minutes." : `Text that is on the board stays there. To delete it with the numbers: vindu source remove ${name}`);
  if (on && entry.on && config.device) await source?.setUp?.();
}

/** So that error output of a script, of which 100,000 characters are kept, never lies whole inside a key, also written for a web address */
const MAX_SECRET_CHARS = 30_000;

async function setSecret(state: State, name: string) {
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error("A name has capital letters, digits and _, such as STRIPE_KEY.");
  const value = process.stdin.isTTY ? await typeHidden(`Value of ${name} (not shown): `) : (await Bun.stdin.text()).replace(/\r?\n$/, "");
  if (!value) throw new Error("Nothing was typed, so nothing is stored.");
  if (value.length > MAX_SECRET_CHARS) throw new Error(`A key has at most ${MAX_SECRET_CHARS} characters, so nothing is stored.`);
  state.alone(() => state.writeSecrets({ ...state.secrets(), [name]: value }));
  say(`${name} is stored on this machine.`);
}

function removeSecret(state: State, name: string) {
  state.alone(() => {
    const secrets = state.secrets();
    if (!Object.hasOwn(secrets, name)) throw new Error("No key with this name is stored on this machine.");
    delete secrets[name];
    state.writeSecrets(secrets);
  });
  say(`${name} is deleted from this machine.`);
}

function typeHidden(question: string): Promise<string> {
  const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() });
  const input = createInterface({ input: process.stdin, output: nowhere, terminal: true });
  // Only now: until here the terminal itself shows what is typed
  process.stdout.write(question);
  return new Promise((resolve, reject) => {
    const end = (settle: () => void) => {
      input.close();
      say("");
      settle();
    };
    input.once("line", (line) => end(() => resolve(line)));
    input.once("SIGINT", () => end(() => reject(new Error("Stopped. Nothing is stored."))));
  });
}

// --- Preview ---

/** "vindu preview": one run of the sources that are on, or would be after pairing, or of the named one. It writes no file and calls no board. */
async function show(state: State, sources: Source[], name: string | undefined, args: string[]): Promise<number> {
  endOnSignal(130, "SIGHUP"); // a closed window. Not for "vindu run": nohup starts that one
  const started = seconds();
  const named = name === undefined ? undefined : settingsOf(state, sources, name);
  const config = named?.config ?? state.config(); // changed in memory only
  const now = state.run();
  const isActive = (source: Source) => config.sources[source.name]?.on && !isBlocked(source.name, config, now);
  if (!named && !config.device) firstSources(config, sources);
  const isPersonal = (source: Source) => DEEP_SOURCES.includes(source.name);
  const unseen = (name: string) => `${name} is read by a second app, Vindu Personal, so this command cannot show it.`;

  if (named) {
    if (!named.source) throw new Error(NOT_HERE(name!));
    if (isPersonal(named.source)) throw new Error(unseen(name!));
    try {
      if (args.length || !isActive(named.source)) setOn(named.source, named.entry, args);
    } catch (error) {
      throw new Error((error as Error).message.replaceAll(`vindu source on ${name}`, `vindu preview ${name}`));
    }
  }
  const chosen = named ? [named.source!] : sources.filter(isActive);
  if (!chosen.length) throw new Error(`No source is on. To see one that is off: vindu preview <name>. Sources: ${sources.map((s) => s.name).join(", ")}.`);

  const secrets = state.secrets();
  const memory = Object.fromEntries(Object.entries(now.sources).map(([name, about]) => [name, about.memory]));
  const { pushes, said } = await preview({ sources: chosen.filter((s) => !isPersonal(s)), config, secrets, hideKeys: () => hideKeys(state, secrets), memory, clock: realClock });

  const { hide, leaked } = hideKeys(state, secrets);
  const shown: typeof pushes = hide(pushes);

  say("This is what vindu would send from this machine now. Nothing goes to vindu, and nothing is stored or changed.");
  for (const { name } of chosen) {
    const { onSeq } = config.sources[name];
    say(`\n${name}, ${onSeq < started ? `on since ${time(onSeq)}` : "as if it was turned on now"}`);
    const own = <T extends { key: string }>(items: T[]) => items.filter(({ key }) => sourceOf(key) === name);
    const definitions = own(shown.flatMap((push) => push.definitions));
    const points = own(shown.flatMap((push) => push.points));
    const snapshots = own(shown.flatMap((push) => push.snapshots));
    const about = DEEP_SOURCES.includes(name) ? unseen(name) : hide(said[name]);
    if (about) say(`  ${plain(about)}`);
    else if (!definitions.length && !points.length && !snapshots.length) say("  Nothing to send.");
    for (const key of new Set([...definitions, ...points, ...snapshots].map((item) => item.key))) {
      const definition = definitions.find((d) => d.key === key);
      say(`  ${key}${definition ? ": " : ""}${Object.entries(definition ?? {}).flatMap(([field, value]) => (field === "key" ? [] : `${field} ${plain(value)}`)).join(", ")}`);
      for (const point of points) if (point.key === key) say(`    ${time(point.ts)}  ${point.value}`);
      for (const { key: its, ts, doc } of snapshots) if (its === key) say(`    ${time(ts)}  ${inspect(doc, { depth: null, maxArrayLength: null, maxStringLength: null, breakLength: 110 }).replaceAll("\n", "\n    ")}`);
    }
  }
  if (!named && readItems(state).some(({ kind, state }) => kind === "collector" && state === "approved")) say("\nNot shown here: the collectors that you approved. To see them: vindu items");
  if (shown.length) say(`\nThe same as JSON, one line for each push:`);
  // JSON leaves these characters as they are, and a terminal can take them as a command.
  for (const push of shown) say(JSON.stringify(push).replace(/[\x7f-\x9f]/g, (character) => `\\u00${character.charCodeAt(0).toString(16)}`));
  if (leaked.size) say(`\nCareful: a push would hold the value of ${[...leaked].join(", ")}. Above, its name stands in its place.`);
  return shown.length ? 0 : 1;
}

// --- Status ---

function status(state: State, sources: Source[], sandbox: Sandbox) {
  const config = state.config();
  const now = state.run();

  say(`vindu ${RUNNER_VERSION}`);
  if (!config.device || !state.tokensOf(config)) say("This machine is not connected to a board. Type `vindu pair`.");
  else {
    const about = now.device === config.device.id ? now : undefined; // else what is stored is about an earlier pairing
    say(`Machine:       ${config.device.name}, on the board of ${config.device.email}`);
    say(`Server:        ${config.server}`);
    const isOld = now.version !== RUNNER_VERSION;
    say(`Runner:        ${!isRunning(state, now.pid) ? "not running" : isOld ? `running, but still version ${now.version ?? "0.1.2 or older"}. To start the new one, type the line that installed vindu once more` : "running"}`);
    say(`Last contact:  ${about?.lastContact ? time(about.lastContact) : "never"}`);
    say(`Last error:    ${about?.lastError ? `${time(about.lastError.at)}: ${about.lastError.text}` : "none"}`);
    if (about?.removed) say(explain({ status: 401 }));
  }
  const kindsOff = (["collector", "action"] as const).filter((kind) => !isShipped(kind)).map((kind) => NOT_SHIPPED[kind]);
  if (!sandbox.isMissing) say(`Items:         ${[itemsOff(now) ? `off. ${itemsOff(now)}` : kindsOff.length ? "on." : "on", ...kindsOff].join(" ")}`);
  const approved = activeItems(state).map(({ name }) => name);
  if (approved.length) say(`Approved:      ${approved.join(", ")}. To see all: vindu items`);

  const names = [...new Set([...sources.map((s) => s.name), ...Object.keys(config.sources)])];
  if (names.length) say("\nSources");
  const width = Math.max(...names.map((name) => name.length)) + 2;
  for (const { name, state: is, content } of report(config, now, sources, []).sources) {
    const source = sources.find((s) => s.name === name);
    const usage = typed(source?.usage ?? "");
    const about = now.sources[name];
    let why = "";
    if (!config.sources[name]?.on) why = usage;
    else if (isBlocked(name, config, now)) why = `Its data was deleted on the board. To send it again: ${usage} (if it stays off, check the clock of this machine)`;
    else if (is === "unavailable" && !usage) why = "This version of the runner does not have it.";
    else why = [about?.reason, about?.refused && `The board refused some data: ${about.refused}`].filter(Boolean).join(" ");
    say(`  ${name.padEnd(width)}${`${is.replace("_", " ")}${content ? ", with text" : ""}`.padEnd(20)}${why}`.trimEnd());
    if (config.sources[name]?.on) for (const line of source?.describe?.(config.sources[name].options) ?? []) say(`      ${plain(line)}`);
  }
  const personal = config.device ? personalOn(config, now) : [];
  if (personal.length) say(`\nPersonal data that is sent: ${personal.join("; ")}. Once a week this machine shows that on its screen, or in ~/.vindu/log without one.`);
}

/** Why no collector and no action runs on this machine, or undefined. */
const itemsOff = ({ sandbox }: RunState) => (sandbox ? sandbox.problem : "The runner checks the sandbox when it starts, and has not done it yet.");

// --- Items ---

function listItems(state: State) {
  const items = readItems(state);
  const now = state.run();
  const width = Math.max(...items.map(({ name }) => name.length)) + 2;
  for (const item of items) {
    const { name, kind, state: is } = item;
    const about = now.sources[sourceNameOf(name)];
    const lastRun = kind === "collector" && is !== "removed" ? `last run ${about?.lastRun ? time(about.lastRun) : "never"}. ` : "";
    let why = about?.reason ?? "";
    if (is === "changed") why = `Its copy here was changed or lost, so it does not run. Type: vindu approve ${name}`;
    else if (is === "removed") why = "The board hears of it at the next contact.";
    else if (is === "unavailable") why = isShipped(kind) ? "It breaks a rule of this version of vindu, so it does not run." : NOT_SHIPPED[kind];
    else if (isDeleted(item, now)) why = `Its data was deleted on the board, so it does not run. To start it again: vindu approve ${name}`;
    else if (about?.refused) why = `${why} The board refused some data: ${about.refused}`.trim();
    say(`  ${name.padEnd(width)}${kind.padEnd(11)}${is.padEnd(13)}${lastRun}${kind === "action" && is === "approved" ? "" : why}`.trimEnd());
  }
  if (!items.length) say("No collector and no action is approved on this machine.");
  else if (itemsOff(now)) say(`\nNone of them runs now. ${itemsOff(now)}`);
  say("\nTo read what waits for your answer: vindu approve");
}

function removeItem(state: State, name: string) {
  if (!removeHere(state, accountOf(state.config()), { name })) throw new Error(`No item with the name ${plain(name)} is approved on this machine. To see them: vindu items`);
  say(`${name} is stopped and its copy is deleted. What it sent stays on the board.`);
}

function isRunning(state: State, pid?: number) {
  try {
    // Written before the machine started: another program can have the number by now
    if (statSync(join(state.dir, "run.json")).mtimeMs < Date.now() - uptime() * 1000) return false;
    return pid !== undefined && process.kill(pid, 0);
  } catch {
    return false;
  }
}

// --- The system service ---

async function uninstall(state: State): Promise<number> {
  const own = fileOf(process.execPath);
  const installed = otherInstalled(own);
  if (installed) {
    console.error(`Another copy of vindu is installed on this machine: ${installed}\nIt uses the same settings, tokens and keys, so nothing was changed. To remove that one, type: ~/.local/bin/vindu uninstall\nTo remove only this copy, delete it by hand.`);
    return 1;
  }
  if (!confirm("Remove the runner, its settings, tokens and keys from this machine?")) {
    say("Nothing was changed.");
    return 1;
  }
  if (!(await lockHome())) {
    console.error("vindu is being installed on this machine in another window, or removed there, so nothing was changed. Try again when that is done.");
    return 1;
  }
  // The installer can have worked in another window while the question stood there
  const late = otherInstalled(own);
  if (late) {
    console.error(`Another copy of vindu was installed on this machine just now: ${late}\nIt uses the same settings, tokens and keys, so nothing was changed. To remove it too, type: ~/.local/bin/vindu uninstall`);
    return 1;
  }
  const other = otherCopy();
  if (other) {
    console.error(`Another copy of vindu runs on this Mac: ${other}\nIt uses the same settings, tokens and keys, so nothing was changed. To remove only this copy, move it to the Trash in Finder.`);
    return 1;
  }
  let failed = "";
  let folders = process.platform === "darwin";
  try {
    folders = DEEP_SOURCES.some((name) => Object.hasOwn(state.config().sources, name));
  } catch {} // a damaged file must not stop this
  try {
    service("remove");
  } catch (error) {
    if (error instanceof OtherCopy) throw error;
    failed = (error as Error).message;
  }
  // And while the service ended, which can take some seconds
  const newer = otherInstalled(own) ?? otherCopy();
  if (newer) throw new OtherCopy(`Another copy of vindu was installed while this one was being removed: ${newer}\nThe settings, tokens and keys were kept. The service may be off now. To turn it on, type: ~/.local/bin/vindu service on`);
  if (!failed) try {
    // Only when its service is gone. Otherwise the system would try to start nothing, and a second try needs the program.
    rmSync(join(homedir(), ".local/bin/vindu"), { force: true });
    removeApps();
  } catch (error) {
    failed = (error as Error).message;
  }
  if (failed) console.error(`vindu is not fully removed: ${failed}`);
  state.remove();
  say(`Settings, tokens and keys are deleted. Data already sent stays on the board until you delete its sources there. Remove the machine there too, under Settings, Machines.`);
  if (folders) say("The folders you allowed for VinduPersonal stay on the list of macOS. Remove them by hand: System Settings, Privacy & Security, Files & Folders.");
  if (process.platform === "linux") say("This account may still run programs while nobody is signed in (lingering), because other programs may need that. To turn it off: loginctl disable-linger");
  return failed ? 1 : 0;
}

/**
 * Keeps install.sh out until this program ends, and waits some seconds for one that works already. False: it still works.
 * The lock is on the home folder itself, as in install.sh: it leaves no file, and the system frees it, also after a crash.
 */
async function lockHome(): Promise<boolean> {
  const isMac = process.platform === "darwin";
  const errno = isMac
    ? dlopen("/usr/lib/libSystem.B.dylib", { __error: { args: [], returns: T.ptr } }).symbols.__error
    : dlopen("libc.so.6", { __errno_location: { args: [], returns: T.ptr } }).symbols.__errno_location;
  const home = openSync(homedir(), "r");
  for (const end = Date.now() + 5000; ; await realClock.sleep(100)) {
    if (flock(home, 2 | 4) === 0) return true; // LOCK_EX | LOCK_NB
    // shortcut: a home folder that knows no locks, as some on a network, is no reason to stop. Then nothing keeps the two apart
    if (read.i32(errno()!) !== constants.errno.EAGAIN) return true;
    if (Date.now() > end) return false;
  }
}

/** On a Mac, the app this program is in and the one for the personal sources beside it. Nothing when it does not run from the app. */
function apps(): string[] {
  const app = process.platform === "darwin" && process.execPath.match(/^.+\/VinduRunner\.app(?=\/Contents\/MacOS\/)/)?.[0];
  return app ? [join(dirname(app), "VinduPersonal.app"), app].filter((path) => existsSync(path)) : [];
}

function removeApps() {
  for (const app of apps()) {
    try {
      rmSync(app, { recursive: true });
    } catch {
      throw new Error(`macOS did not let vindu remove ${app}. Move it to the Trash in Finder.`);
    }
  }
}

type ServiceAction = "on" | "off" | "status" | "remove";

function service(action: ServiceAction): string {
  // All copies share one service and one helper beside it, so "off" from any of them would end those of the installed one.
  const other = action === "off" ? (otherInstalled() ?? otherCopy()) : undefined;
  if (other) {
    say(`Another copy of vindu is in use on this machine and was left alone: ${other}`);
    action = "status";
  }
  if (process.platform !== "darwin") return systemd(action);
  const is = loginItem(action);
  // The app for the personal sources asks for its own login item. When macOS refuses that one, the runner works all the same.
  const second = apps().find((app) => app.endsWith("/VinduPersonal.app"));
  if (second && action !== "status") {
    const { success, stderr } = Bun.spawnSync([join(second, "Contents/MacOS/login-item"), action === "on" ? "on" : "off"]);
    if (!success && action === "on") console.error(stderr.toString().trim());
    else if (!success) throw new Error(stderr.toString().trim());
  }
  return is;
}

function systemctl(args: string[]) {
  if (!Bun.which("systemctl")) return { ok: false, text: "This system has no systemd." };
  const { success, stdout, stderr } = Bun.spawnSync(["systemctl", "--user", ...args]);
  return { ok: success, text: (stdout.toString() + stderr.toString()).trim() };
}

/** Linux only. "on" also writes the unit, so each version of the program brings its own. */
export function systemd(action: ServiceAction, home = homedir(), run = systemctl): string {
  const unit = join(home, ".config/systemd/user/vindu.service");
  const must = (...args: string[]) => {
    const { ok, text } = run(args);
    if (!ok) throw new Error(text || `systemctl --user ${args.join(" ")} failed`);
  };
  if (action === "remove") {
    if (!existsSync(unit)) return "inactive";
    must("disable", "--now", "vindu.service");
    rmSync(unit);
    must("daemon-reload");
    return "inactive";
  }
  if (action === "on") {
    mkdirSync(dirname(unit), { recursive: true });
    writeFileSync(unit, unitText);
    must("daemon-reload");
    must("enable", "--now", "vindu.service");
  }
  if (action === "off") must("disable", "--now", "vindu.service");
  return run(["is-active", "vindu.service"]).text;
}

/** SMAppService through the Objective-C runtime, so no Swift helper is needed. Works only from inside the app. */
function loginItem(action: ServiceAction): string {
  dlopen("/System/Library/Frameworks/ServiceManagement.framework/ServiceManagement", { SMAppServiceErrorDomain: { args: [], returns: T.ptr } });
  const lib = "/usr/lib/libobjc.A.dylib";
  const c = (text: string) => Buffer.from(text + "\0");
  const { objc_getClass: cls, sel_registerName: sel } = dlopen(lib, {
    objc_getClass: { args: [T.ptr], returns: T.ptr },
    sel_registerName: { args: [T.ptr], returns: T.ptr },
  }).symbols;
  // One C function, called with three shapes.
  const object = dlopen(lib, { objc_msgSend: { args: [T.ptr, T.ptr, T.ptr], returns: T.ptr } }).symbols.objc_msgSend;
  const number = dlopen(lib, { objc_msgSend: { args: [T.ptr, T.ptr], returns: T.i64 } }).symbols.objc_msgSend;
  const yes = dlopen(lib, { objc_msgSend: { args: [T.ptr, T.ptr, T.ptr], returns: T.bool } }).symbols.objc_msgSend;
  const file = object(cls(c("NSString")), sel(c("stringWithUTF8String:")), c("day.vindu.runner.plist") as unknown as Pointer);
  const agent = object(cls(c("SMAppService")), sel(c("agentServiceWithPlistName:")), file);
  if (!agent) throw new Error("macOS gave no login item.");
  const now = () => ["not registered", "enabled", "requires approval", "not found"][Number(number(agent, sel(c("status"))))];

  if (action === "status") return now();
  const register = action === "on";
  // For macOS every copy of the app is the same one, and "remove" from any of them ends the one that runs.
  const other = action === "remove" ? (otherInstalled() ?? otherCopy()) : undefined;
  if (other) throw new OtherCopy(`Another copy of vindu is in use on this Mac: ${other}\nIt uses the same settings, tokens and keys, so nothing was changed.`);
  // Off and not there are the same. Asking macOS to unregister something it does not know is an error.
  const isGone = () => !register && !["enabled", "requires approval"].includes(now());
  if (isGone()) return endProgram(), now();
  const error = new BigInt64Array(1);
  const done = yes(agent, sel(c(register ? "registerAndReturnError:" : "unregisterAndReturnError:")), error as unknown as Pointer);
  if (register && now() === "requires approval") throw new Error("macOS does not start vindu at login, because that is switched off. Turn it on in System Settings, General, Login Items & Extensions.");
  // Seen once in 61 times on macOS 27.3: it removed the login item, called that error 1 and left the program running.
  if (!done && isGone()) return endProgram(), now();
  // Apple's header calls adding what is there already an error. macOS 27.3 says yes to it.
  if (!done && !(register && now() === "enabled")) {
    const code = error[0] ? Number(number(Number(error[0]) as Pointer, sel(c("code")))) : "unknown";
    throw new Error(`macOS refused to ${register ? "add" : "remove"} the login item (error ${code}). It is ${now()}.`);
  }
  return now();
}

const JOB = `gui/${process.getuid!()}/day.vindu.runner`;
const launchctl = (action: "print" | "bootout") => Bun.spawnSync(["launchctl", action, JOB]);

/** On a Mac, the file of a program that runs, without links. Undefined when that file is gone. */
function programOf(pid: number): string | undefined {
  const path = Buffer.alloc(4096);
  const { proc_pidpath } = dlopen("/usr/lib/libSystem.B.dylib", { proc_pidpath: { args: [T.i32, T.ptr, T.u32], returns: T.i32 } }).symbols;
  const length = proc_pidpath(pid, path, path.length);
  return length > 0 ? path.toString("utf8", 0, length) : undefined;
}

/** The file that the service of vindu runs now. macOS has one service of this name for the whole account, so it can be of another copy. */
function runningProgram(): string | undefined {
  const pid = /^\tpid = (\d+)$/m.exec(launchctl("print").stdout.toString())?.[1];
  return pid ? programOf(Number(pid)) : undefined;
}

/** For "uninstall": the other copy uses the same ~/.vindu, so nothing in there may be deleted. */
class OtherCopy extends Error {}

// Only "not there" counts as no copy. Any other error ends the command before it changes anything.
const fileOf = (path: string) => statSync(path, { bigint: true, throwIfNoEntry: false });
const isSame = (a: ReturnType<typeof fileOf>, b: ReturnType<typeof fileOf>) => a?.ino === b?.ino && a?.dev === b?.dev;

/** The program that ~/.local/bin/vindu leads to when that is not this one. install.sh makes that command, so it names the installed copy also while that one does not run.
 * With `own`, this program as it was some time ago, it also finds an update that put another file in the same place. */
function otherInstalled(own = fileOf(process.execPath)): string | undefined {
  if (!isSame(fileOf(process.execPath), own)) return process.execPath;
  const command = join(homedir(), ".local/bin/vindu");
  if (!fileOf(command)) return;
  // On a Mac it is the script of after-install.sh
  const program = (process.platform === "darwin" && /^#!.+\nexec "(.+)" "\$@"\n/.exec(readFileSync(command, "utf8"))?.[1]) || command;
  const there = fileOf(program);
  return there && !isSame(there, own) ? program : undefined;
}

/** On a Mac, the program of vindu's service when that is not this one. Every copy uses the same ~/.vindu. */
function otherCopy(): string | undefined {
  const running = process.platform === "darwin" ? runningProgram() : undefined;
  return running && running !== programOf(process.pid) ? running : undefined;
}

/** For this very program when it still runs without its login item. It ends no other one: see loginItem. */
function endProgram() {
  const isOwn = () => {
    const running = runningProgram();
    return running !== undefined && running === programOf(process.pid);
  };
  if (!isOwn()) return;
  launchctl("bootout");
  // It answers before the program is gone
  for (const end = Date.now() + 10_000; isOwn() && Date.now() < end; ) Bun.sleepSync(50);
  if (isOwn()) throw new Error("macOS did not end the program that still runs. Restart this Mac and try again.");
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
