// The files in ~/.vindu. Commands write config, tokens and secrets, one command at a time (see alone). Only the service writes run.json. Of an item, in items/, a command writes the files and the service only deletes them. On a Mac, runner-personal reads config and tokens and writes personal.json. Other programs of the same user can read and change these files.
import { dlopen, FFIType as T } from "bun:ffi";
import { appendFileSync, chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { RUNNER_VERSION, type ItemKind, type ItemReport, type NextRequest, type SourceState } from "./protocol";
import { SHIPPED } from "./sandbox";
import type { Source } from "./sources";

/** The system's own lock on an open file or folder */
export const flock = (file: number, how: number) => dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", { flock: { args: [T.i32, T.i32], returns: T.i32 } }).symbols.flock(file, how);

export const DEFAULT_SERVER = "https://www.vindu.day";
const LOG_BYTES = 1024 * 1024;

/** `onSeq` is the Unix second when the source was turned on, and at least one more than before. */
export type SourceSettings = { on: boolean; onSeq: number; content: boolean; options?: unknown };
export type Config = {
  server: string;
  device?: { id: string; name: string; email: string; accountId?: string };
  sources: Record<string, SourceSettings>;
};
/** `device` and `server` are the ones they were made for. 0.1.0 and 0.1.1 did not store `server`. `deep` is for the second program on a Mac, from M4. */
export type Tokens = { device: string; server?: string; main: string; deep?: string };
export type Secrets = Record<string, string>;

/**
 * What the owner said about one item of the board. Its bytes lie beside it, and `sha256` is the hash that he approved.
 * `removed`: he took it back, and the server may not know it yet. `approvedAt` is the Unix second, always later than for the last item of this name.
 * `account` is whose board he said it for, see accountOf. 0.1.0 and 0.1.1 did not store it: such a yes counts for nobody, and is asked again.
 */
export type ItemRecord = { account: string; id: string; kind: ItemKind; name: string; sha256: string; approvedAt: number; state: "approved" | "removed" };

/** The scripts of a chat that wait for "Add to board", by their SHA-256, the newest last. A command writes it and the service deletes it, one at a time (see alone). `at`: the last draft. */
export type WaitingScripts = { code: string; hashes: string[]; account: string; at: number };

/** What the service knows about one source, or about one collector under the first part of its keys. */
export type SourceRun = {
  /** The start of the last run, good or bad. */
  lastRun?: number;
  /** `now` of the last run that worked. */
  lastOk?: number;
  state?: SourceState;
  reason?: string;
  /** What the server refused in the last push. */
  refused?: string;
  /** The server refuses this source until onSeq is higher than this. */
  blockedSeq?: number;
  memory?: unknown;
};

/**
 * Whose board this machine sends to. Nothing that was collected or allowed for one account goes to another one, also not to
 * one that was made again with the same address. Without its id (paired before 0.1.1) each pairing counts as another account.
 */
export const accountOf = ({ server, device }: Config) => device && `${device.email} (${device.accountId ?? device.id}) at ${server}`;

export type RunState = {
  pid?: number;
  /** The version of that program. Missing when one before 0.1.3 wrote this file. */
  version?: string;
  /** The device that the rest is about. */
  device?: string;
  /** Its account, see accountOf. Missing when version 0.1.0 wrote this file. */
  account?: string;
  /** The server does not know this device any more. */
  removed?: boolean;
  lastContact?: number;
  lastError?: { at: number; text: string };
  /** When this machine last said on its screen which personal sources are on, or when the first of them was seen. */
  noticeAt?: number;
  /** The self-test of the sandbox at the last start: `problem` says why items are off. Missing until it is over. */
  sandbox?: { problem?: string };
  sources: Record<string, SourceRun>;
};

/** What the second program on a Mac, runner-personal, says about its last run of one source. It never holds data. */
export type PersonalRun = { onSeq: number; at: number; lastOk?: number; state: string; refused?: string; blocked?: boolean };

export class State {
  constructor(readonly dir = join(homedir(), ".vindu")) {}

  config = (): Config => this.read("config.json") ?? { server: DEFAULT_SERVER, sources: {} };
  tokens = (): Tokens | undefined => this.read("tokens.json");
  /** None when the two files are of different pairings: "vindu pair" writes one after the other and can stop in between, and a token goes only to the server that made it. */
  tokensOf = ({ server, device }: Config): Tokens | undefined => {
    const tokens = this.tokens();
    // One without a server is from an older version. It counts, so that an update keeps the machine connected: each new pairing names it
    return device && tokens?.device === device.id && (tokens.server ?? server) === server ? tokens : undefined;
  };
  secrets = (): Secrets => this.read("secrets.json") ?? {};
  /** The service makes this file again, so a damaged one counts as none. */
  run = (): RunState => {
    try {
      return this.read("run.json") ?? { sources: {} };
    } catch {
      return { sources: {} };
    }
  };

  /** Written by runner-personal, by source. Damaged or missing counts as none. */
  personal = (): Record<string, PersonalRun | undefined> => {
    try {
      return this.read("personal.json")?.sources ?? {};
    } catch {
      return {};
    }
  };

  private isAlone = false;
  /**
   * Reads and writes with no other vindu in between: a command that works from what it read before would bring back what was just
   * turned off or removed. Nothing in `work` may wait. The system frees the lock, also after a crash.
   */
  alone<R>(work: () => R): R {
    if (this.isAlone || !existsSync(this.dir)) return work(); // the first command on this machine
    const folder = openSync(this.dir, "r");
    try {
      // shortcut: a home folder that knows no locks, as some on a network, is no reason to stop. Then nothing keeps two apart
      flock(folder, 2); // LOCK_EX
      this.isAlone = true;
      return work();
    } finally {
      this.isAlone = false;
      closeSync(folder);
    }
  }

  writeConfig = (config: Config) => this.write("config.json", config);
  writeTokens = (tokens: Tokens) => this.write("tokens.json", tokens);
  writeSecrets = (secrets: Secrets) => this.write("secrets.json", secrets);

  /** Those of this account, see accountOf. Damaged ones are left out. The board still knows them, so "vindu approve" asks about them again. */
  itemRecords(account: string | undefined): ItemRecord[] {
    if (!account) return [];
    const dir = join(this.dir, "items");
    const names = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")).sort() : [];
    return names.flatMap((name) => {
      try {
        const record: ItemRecord = this.read(`items/${name}`);
        return `${record.id}.json` === name && record.account === account && (record.state === "approved" || record.state === "removed") ? record : [];
      } catch {
        return [];
      }
    });
  }

  itemCopy = (id: string): Buffer | undefined => {
    try {
      return readFileSync(join(this.dir, `items/${id}.txt`));
    } catch {
      return undefined;
    }
  };

  /** Without a copy, one that is there is deleted. */
  writeItem(record: ItemRecord, copy?: Buffer) {
    if (copy) this.writeBytes(`items/${record.id}.txt`, copy);
    this.write(`items/${record.id}.json`, record);
    if (!copy) rmSync(join(this.dir, `items/${record.id}.txt`), { force: true });
  }

  forgetItem(id: string) {
    for (const end of ["json", "txt"]) rmSync(join(this.dir, `items/${id}.${end}`), { force: true });
  }

  /** All of them, also what lies there damaged. */
  forgetItems = () => rmSync(join(this.dir, "items"), { recursive: true, force: true });

  /** One for each chat. A damaged one is left out. */
  waitingScripts(): WaitingScripts[] {
    const dir = join(this.dir, "chats");
    return (existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : []).flatMap((name) => {
      try {
        const waiting: WaitingScripts = this.read(`chats/${name}`);
        return `${waiting.code}.json` === name && Array.isArray(waiting.hashes) ? waiting : [];
      } catch {
        return [];
      }
    });
  }

  private waitingOf = (code: string) => this.waitingScripts().find((one) => one.code === code);
  addWaiting({ code, hash, account, at }: Omit<WaitingScripts, "hashes"> & { hash: string }) {
    this.alone(() => {
      const before = this.waitingOf(code);
      const others = before?.account === account ? before.hashes.filter((one) => one !== hash) : [];
      this.write(`chats/${code}.json`, { code, hashes: [...others, hash], account, at } satisfies WaitingScripts);
    });
  }
  /** `hash`: only the drafts up to this one, because he can still add a newer one. Without it all, unless a newer one came since. */
  forgetWaiting({ code, at }: WaitingScripts, hash?: string) {
    if (this.waitingOf(code)) this.alone(() => { // "vindu uninstall" can have taken the folder away
      const now = this.waitingOf(code);
      if (!now || (!hash && now.at !== at)) return;
      const newer = hash ? now.hashes.slice(now.hashes.indexOf(hash) + 1) : [];
      if (newer.length) this.write(`chats/${code}.json`, { ...now, hashes: newer });
      else rmSync(join(this.dir, `chats/${code}.json`), { force: true });
    });
  }
  /** For a "vindu draft" that tries a script. Says later if "vindu source off script" was typed since, which takes all of this folder away. */
  isTrying(): () => boolean {
    const name = `chats/trying-${process.pid}`;
    this.alone(() => this.write(name, {}));
    process.on("exit", () => rmSync(join(this.dir, name), { force: true }));
    return () => existsSync(join(this.dir, name));
  }
  forgetAllWaiting = () => this.alone(() => rmSync(join(this.dir, "chats"), { recursive: true, force: true }));

  /**
   * The newest "vindu pair" counts, because an older one can go on in a window that nobody sees any more. Says later which one
   * is the newest: this one, another one, or none because "vindu uninstall" took the folder away.
   */
  startPairing(): () => "this" | "another" | "none" {
    const id = crypto.randomUUID();
    this.alone(() => this.write("pairing.json", id));
    const which = () => {
      const newest = this.read("pairing.json");
      return newest === id ? "this" : newest ? "another" : "none";
    };
    process.on("exit", () => which() === "this" && rmSync(join(this.dir, "pairing.json")));
    return which;
  }

  /** Does nothing after "vindu uninstall" took the folder away. */
  writeRun(run: RunState) {
    if (existsSync(join(this.dir, "config.json"))) this.write("run.json", run);
  }

  /** One line for the local log. Never a token, a key, a value, a label or a document. After an action also what it printed. */
  log = (text: string) => {
    const dir = join(this.dir, "log");
    const file = join(dir, "vindu.log");
    if (!existsSync(this.dir)) return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (existsSync(file) && statSync(file).size > LOG_BYTES) renameSync(file, `${file}.old`);
    appendFileSync(file, `${new Date().toISOString()} ${text}\n`, { mode: 0o600 });
  };

  /** Not while a "vindu pair" writes: that one looks for the folder first */
  remove() {
    this.alone(() => rmSync(this.dir, { recursive: true, force: true }));
  }

  private read(name: string) {
    const file = join(this.dir, name);
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch (error: any) {
      if (error.code === "ENOENT") return undefined;
      throw error;
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${file} is damaged`); // the parser's own message would quote the file
    }
  }

  private write = (name: string, value: unknown) => this.writeBytes(name, JSON.stringify(value, null, 2));

  // Written under another name and then renamed, so a crash cannot leave half a file.
  private writeBytes(name: string, bytes: string | Buffer) {
    const file = join(this.dir, name);
    for (const dir of [this.dir, dirname(file)]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    }
    const part = `${file}.${process.pid}`;
    rmSync(part, { force: true });
    const fd = openSync(part, "wx", 0o600);
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(part, file);
  }
}

/** Items of some kind may run here. Which kind may not, each item says itself. */
const isSandboxOk = ({ sandbox }: RunState) => !!sandbox && !sandbox.problem && Object.values(SHIPPED[process.platform as keyof typeof SHIPPED] ?? {}).includes(true);

/** The body of runner/next. */
export function report(config: Config, run: RunState, sources: Source[], items: ItemReport[]): NextRequest {
  const names = new Set([...sources.map((s) => s.name), ...Object.keys(config.sources)]);
  return {
    runnerVersion: RUNNER_VERSION,
    sandboxOk: isSandboxOk(run),
    items: items.map(({ id, name, sha256, state }) => ({ id, name, sha256, state })),
    sources: [...names].map((name) => {
      const { on, onSeq, content } = config.sources[name] ?? { on: false, onSeq: 0, content: false };
      return { name, state: on ? stateOf(name, config, run, sources) : "off", content, onSeq };
    }),
  };
}

/** The state of a source that is turned on here. A deleted source counts as off: it is, until it is turned on again. */
function stateOf(name: string, config: Config, run: RunState, sources: Source[]): SourceState {
  if (!sources.some((s) => s.name === name)) return "unavailable";
  if (isBlocked(name, config, run)) return "off";
  return run.sources[name]?.state ?? "on";
}

/** As if it was typed: "vindu source on <name>" with these words after it. The caller stores the settings. */
export function setOn({ name, usage, options }: Source, entry: SourceSettings, args: string[]) {
  if (options) entry.options = options(args, entry.options);
  else if (args.length) throw new Error(`${name} takes no options: ${usage}`);
  entry.on = true;
  entry.onSeq = Math.max(entry.onSeq + 1, Math.floor(Date.now() / 1000));
}

/** The source was deleted on the board, and nobody turned it on here since. */
export const isBlocked = (name: string, config: Config, run: RunState) => (run.sources[name]?.blockedSeq ?? -1) >= (config.sources[name]?.onSeq ?? 0);

/**
 * No source may send a key, but a script of the owner can. The screen is no place for it, and the owner must know. `hide`
 * puts the name of each stored key and token in its place, and `leaked` has the names it found. `given`: the keys that the
 * script got, because one of them can be replaced or removed by now. `hideInErrors` is for error output, which can begin or end
 * in the middle of a key: only its end is kept, and a program can be ended while it writes.
 */
export function hideKeys(state: State, given: Secrets = {}) {
  const stored = [
    ...[...Object.entries(state.secrets()), ...Object.entries(given)].flatMap(([name, secret]) => [[name, secret], ...keysIn(secret).map((inner) => [name, inner])]),
    ...Object.entries(state.tokens() ?? {}).map(([name, token]) => [`tokens.${name}`, token]),
  ]
    .map(([name, secret]) => [name, secret?.trim()])
    .filter(([name, secret]) => secret && name !== "tokens.device" && name !== "tokens.server") // these are no secrets
    // As it was pasted, but a program can drop a space around it; in JSON; and in a web address, which an error often names
    .flatMap(([name, secret]) => [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret), String(new URLSearchParams([["", secret]])).slice(1)].map((form) => [name, form.replace(/\s+/g, "")]));
  const leaked = new Set<string>();
  /** The names in place of the keys. All places are looked up in `text` as it is, so no key is cut by the name of another one. Without white space, because a tool can break a line inside a key. */
  const masked = (text: string, isCut = false) => {
    const from: number[] = []; // where each character of `bare` stands in `text`
    const bare = text.replace(/\s+|\S/g, (part, at) => (part.trim() ? (from.push(at), part) : ""));
    const places: { from: number; to: number; name: string }[] = [];
    const add = (start: number, length: number, name: string) => places.push({ from: from[start], to: from[start + length - 1] + 1, name });
    for (const [name, secret] of stored) {
      for (let at = bare.indexOf(secret); at >= 0; at = bare.indexOf(secret, at + 1)) add(at, secret.length, name);
      // Half a key at both ends. From 4 characters on: fewer say nothing about a key, and stand at the end of many a word
      const half = (isThere: (length: number) => boolean) => {
        for (let length = isCut ? secret.length - 1 : 0; length >= 4; length--) if (isThere(length)) return length;
      };
      const [end, start] = [half((length) => bare.startsWith(secret.slice(-length))), half((length) => bare.endsWith(secret.slice(0, length)))];
      if (end) add(0, end, name);
      if (start) add(bare.length - start, start, name);
    }
    let [shown, done] = ["", 0];
    for (const { from, to, name } of places.sort((a, b) => a.from - b.from || b.to - a.to)) {
      leaked.add(name);
      if (from >= done) shown += `${text.slice(done, from)}[${name}]`;
      done = Math.max(done, to);
    }
    return shown + text.slice(done);
  };
  const hide = (value: unknown): any => {
    if (typeof value === "string") return masked(value);
    if (typeof value === "number") return hide(stored.find(([, secret]) => Number(secret) === value)?.[1]) ?? value;
    if (Array.isArray(value)) return value.map(hide);
    return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [hide(key), hide(inner)])) : value;
  };
  const hideInErrors = (text: string) => masked(text, true);
  return { hide, hideInErrors, leaked };
}

/** The keys inside a stored JSON file, such as that of Google, also as the file writes them (`\u003d` for `=`). None in any other secret. */
function keysIn(secret: string): string[] {
  const found: string[] = [];
  try {
    const look = (name: string, value: unknown, { source }: { source?: string } = {}) => {
      if (typeof value === "string" && /(key|secret|token|password)$/i.test(name)) found.push(value, ...(source ? [source.slice(1, -1)] : []));
      return value;
    };
    JSON.parse(secret, look);
  } catch {} // no JSON
  return found;
}
