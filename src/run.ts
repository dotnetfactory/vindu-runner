// The service: collects on schedule, sends, and keeps one call open. Started by the system with "vindu run".
import { runAction } from "./actions";
import { Client, explain, isOk, Waits, type Answer, type Fetch } from "./client";
import { collectorSource } from "./collectors";
import { readItems, type LocalItem } from "./items";
import { LIMITS, RUNNER_VERSION, sourceOf, type Command, type MakeRequest, type PushResponse, type SourceState } from "./protocol";
import { fits, Queue, type Batch } from "./queue";
import type { Sandbox } from "./sandbox";
import { repeat, type Clock } from "./schedule";
import { secretNames, SourceProblem, type Run, type Source } from "./sources";
import { NOTICE_SEC, noticeText, notifier, personalOn, type Notify } from "./sources/notice";
import { runProgram, type RunProgram } from "./sources/program";
import { accountOf, hideKeys, isBlocked, report, type Config, type RunState, type Secrets, type SourceRun, type SourceSettings, type State } from "./state";

const SETTINGS_MS = 2_000;
/** Sources that run in the same minute share a push. */
const GATHER_MS = 2_000;
/** Between two calls of runner/next, so an answer that comes at once cannot make a tight loop. */
const NEXT_MS = 1_000;
/** Is a draft with a script added? Asked often in its first hour, while somebody looks at the board. */
const ADDED_MS = 5_000;
const ADDED_LATER_SEC = 30;
/** The day of a code, and one more after "Add to board" */
export const CHAT_SEC = 2 * 24 * 60 * 60;
const FINISH_TRIES = 3;
const FINISH_SEC = 180;
/** So many calls in a row ended early by the server mean that another runner uses the same token. */
const CUT_SHORT = 3;

export type Parts = { state: State; sources: Source[]; clock: Clock; random: () => number; fetch?: Fetch; notify?: Notify; signal: AbortSignal; sandbox: Sandbox; program?: RunProgram; /** The command that starts this program again */ self?: string[] };

/** Runs until the signal ends. Before pairing, and after the machine was removed, it only watches the settings. */
export async function run(parts: Parts): Promise<void> {
  const { state, clock, signal, sandbox } = parts;
  // The text of an unexpected error can hold a path, so it is not shown.
  const checked = sandbox.ready().catch(() => "The check of the sandbox stopped with an unexpected error.");
  let removed: string | undefined; // run.json says it too, but a full disk can keep it from being written
  while (!signal.aborted) {
    const last = state.run();
    const config = quietly(state.config);
    const token = config && quietly(() => state.tokensOf(config))?.main;
    const id = config?.device?.id;
    if (id && token && removed !== id && !(last.removed && last.device === id)) {
      if (await connected(parts, config as Paired, token, last, checked)) removed = id;
    } else await clock.sleep(SETTINGS_MS, signal);
  }
}

type Paired = Config & { device: NonNullable<Config["device"]> };

/** One pairing, until the machine is removed (gives true), paired again or uninstalled. */
async function connected({ state, sources, clock, random, fetch, notify = notifier(), signal, sandbox, program = runProgram, self = [] }: Parts, config: Paired, token: string, last: RunState, checked: Promise<string | undefined>) {
  const { id } = config.device;
  const account = accountOf(config)!;
  const client = new Client(config.server, clock, fetch);
  const queue = new Queue();
  const over = new AbortController();
  const end = () => over.abort();
  signal.addEventListener("abort", end);

  // Another device is another name on the board. What a source remembers stays, and that it was deleted.
  // Not for another account: what a source remembers can hold numbers that wait to be sent.
  const isSame = last.account === account;
  const known = last.device === id && (isSame || last.account === undefined);
  const now: RunState = known ? last : { noticeAt: last.noticeAt, sources: Object.fromEntries(Object.entries(last.sources).map(([name, { memory, blockedSeq }]) => [name, { memory: isSame ? memory : undefined, blockedSeq }])) };
  Object.assign(now, { pid: process.pid, version: RUNNER_VERSION, device: id, account, sandbox: undefined });

  /** `config` as it is in the file, without the collectors. */
  let typed = config;
  let items: LocalItem[] = [];
  let collectors: Source[] = [];
  let secrets: Record<string, string> = {};
  let settingsText = "";
  let nextCall = new AbortController();
  let wake = () => {};
  let lastProblem = "";
  const loops = new Map<string, { settings: string; stop: AbortController }>();
  /** The time of the last document per key. */
  const lastDoc = new Map<string, number>();

  const seconds = () => Math.floor(clock.now() / 1000);
  const save = () => void (over.signal.aborted || quietly(() => state.writeRun(now)));
  const log = (text: string) => void quietly(() => state.log(text));
  const of = (name: string) => (now.sources[name] ??= {});

  function reached() {
    now.lastContact = seconds();
    lastProblem = "";
    save();
  }

  function failed(answer: Answer) {
    const text = explain(answer);
    now.lastError = { at: seconds(), text };
    if (answer.status === 401) now.removed = true;
    if (text !== lastProblem) log(text);
    lastProblem = text;
    save();
    if (answer.status === 401) end();
  }

  // --- Settings ---

  function readSettings() {
    let fresh: [Config, Record<string, string>, LocalItem[]];
    try {
      fresh = [state.config(), state.secrets(), readItems(state, account)];
    } catch {
      return; // half edited by hand: the last good ones stay
    }
    const text = JSON.stringify(fresh);
    if (text === settingsText) return;
    if (fresh[0].device?.id !== id || accountOf(fresh[0]) !== account) return end();
    const before = config.sources;
    settingsText = text;
    typed = fresh[0] as Paired;
    [, secrets, items] = fresh;
    const running = now.sandbox && !now.sandbox.problem ? items.flatMap((item) => collectorSource(item, state, sandbox) ?? []) : [];
    config = { ...typed, sources: { ...typed.sources, ...Object.fromEntries(running.map(({ source, settings }) => [source.name, settings])) } };
    const stopped = collectors.filter(({ name }) => !config.sources[name]);
    collectors = running.map(({ source }) => source);
    for (const source of [...sources, ...stopped, ...collectors]) applySettings(source, before[source.name]);
    nextCall.abort();
  }

  /** `before` is given when the settings were read again. Unsent data goes out only under the settings it was collected under. */
  function applySettings(source: Source, before?: SourceSettings) {
    const { name } = source;
    const settings = config.sources[name];
    if (!settings?.on || (before && settings.onSeq !== before.onSeq)) queue.drop((key) => sourceOf(key) === name);
    if (before?.content && !settings?.content) queue.drop((key) => sourceOf(key) === name && queue.classOf(key) === "content");

    const own = secretsOf(source, secrets, settings?.options);
    const active = settings?.on && !isBlocked(name, config, now);
    const text = active ? JSON.stringify([settings, own]) : "";
    const loop = loops.get(name);
    if ((loop?.settings ?? "") === text) return;
    loop?.stop.abort();
    loops.delete(name);
    if (!active) return;
    const stop = new AbortController();
    loops.set(name, { settings: text, stop });
    void repeat(everySecOf(source, settings.options), clock, stop.signal, () => collect(source, secretsOf(source, secrets, settings.options), stop.signal)); // read again: a script names its keys itself
  }

  async function watchSettings() {
    while (!over.signal.aborted) {
      await clock.sleep(SETTINGS_MS, over.signal);
      if (!over.signal.aborted) readSettings();
    }
  }

  // --- Collecting ---

  async function collect(source: Source, own: Secrets, stopped: AbortSignal) {
    const about = of(source.name);
    about.lastRun = seconds();
    const setState = (state: SourceState, reason?: string) => {
      if (state !== "on" && (about.state !== state || about.reason !== reason)) log(`${source.name}: ${reason}`);
      Object.assign(about, { state, reason });
    };
    try {
      const done = await gather(source, { sources: config.sources, secrets: own, hideKeys: () => hideKeys(state, own), about, queue, lastDoc, clock, log, signal: stopped });
      if (!done) return;
      Object.assign(about, { lastOk: done.minute }, done.memory !== undefined && { memory: done.memory });
      setState(done.problem?.state ?? "on", done.problem?.message ?? done.note);
      wake();
    } catch (error) {
      if (stopped.aborted) return;
      const problem = problemOf(error);
      setState(problem.state, problem.message);
    }
    save();
  }

  /** Once a week, or as soon as the machine is awake again. */
  async function giveNotice() {
    const on = personalOn(config, now);
    if (!on.length) return;
    // The first week begins now. Not the difference alone: the clock may have been wrong
    if (now.noticeAt !== undefined) {
      if (Math.abs(seconds() - now.noticeAt) < NOTICE_SEC) return;
      const seen = await notify(noticeText(on), over.signal);
      if (seen === "open") return;
      if (seen === "no_screen") log(`This machine sends personal data: ${on.join("; ")}.`);
    }
    now.noticeAt = seconds();
    save();
  }

  // --- Sending ---

  async function push() {
    const waits = new Waits(random);
    while (!over.signal.aborted) {
      readSettings(); // what was just turned off must not go out
      if (over.signal.aborted) return;
      const batch = nextPush(queue, config, clock);
      if (!batch) {
        await new Promise<void>((resolve) => (wake = resolve));
        await clock.sleep(GATHER_MS, over.signal);
        continue;
      }
      const answer = await client.call("POST", "/push", { token, body: batch, signal: over.signal });
      if (over.signal.aborted) return;
      if (isOk(answer) && Array.isArray(answer.body?.refused)) {
        waits.reset();
        stored(batch, answer.body);
        reached();
      } else if ([400, 413, 422].includes(answer.status) && /^[a-z_]+$/.test(answer.body?.code ?? "")) {
        // Our server says that this body is wrong, so it would say so again. Any other 4xx can come from a proxy, or while the site changes.
        waits.reset();
        queue.sent(batch, () => false);
        failed(answer);
        log(`A push was dropped: ${answer.status} ${answer.body.code}`);
      } else {
        failed(answer);
        await clock.sleep(waits.next(isOk(answer) ? { status: 0 } : answer) * 1000, over.signal);
      }
    }
  }

  function stored(batch: Batch, { refused }: PushResponse) {
    const again = new Set<string>();
    const reasons = new Map<string, Set<string>>();
    for (const { key, reason } of refused) {
      const name = sourceOf(key);
      if (reason === "unknown_key" && queue.defined(key) && !batch.definitions.some((d) => d.key === key)) again.add(key);
      // The source was turned on again after this push went out. That says nothing about the data since then.
      else if (reason === "source_off" && batch.sources[name] !== config.sources[name]?.onSeq) continue;
      else reasons.set(name, (reasons.get(name) ?? new Set()).add(reason));
    }
    queue.sent(batch, (key) => again.has(key));
    for (const name of Object.keys(batch.sources)) {
      const text = [...(reasons.get(name) ?? [])].join(", ") || undefined;
      if (text && text !== of(name).refused) log(`${name}: the board refused data: ${text}`);
      of(name).refused = text;
      if (!reasons.get(name)?.has("source_off")) continue;
      of(name).blockedSeq = batch.sources[name];
      queue.drop((key) => sourceOf(key) === name);
      const source = [...sources, ...collectors].find((s) => s.name === name);
      if (source) applySettings(source);
    }
  }

  // --- Scripts of a chat with the customer's own AI ---

  /**
   * The press on "Add to board" is his yes, so nothing is left for him to do. Only a script that waits on this machine with the
   * hash of the added one: the server cannot name another. "vindu finish" does the work, because only a command writes the settings.
   */
  async function startAdded() {
    /** By the code: when the board was asked last, how often the script `hash` failed to start, and that it runs while a newer draft waits */
    const tried = new Map<string, { at: number; hash?: string; tries: number; isOn?: boolean }>();
    const waits = new Waits(random);
    let wait = ADDED_MS;
    while (!over.signal.aborted) {
      await clock.sleep(wait, over.signal);
      wait = ADDED_MS;
      for (const waiting of quietly(() => state.waitingScripts()) ?? []) {
        if (over.signal.aborted) return;
        const { code, hashes } = waiting;
        const forget = (hash?: string) => {
          tried.delete(code);
          quietly(() => state.forgetWaiting(waiting, hash));
        };
        const since = (at: number) => Math.abs(seconds() - at); // the clock may have been wrong
        const last = tried.get(code) ?? { at: 0, tries: 0 };
        if (waiting.account !== account || since(waiting.at) > CHAT_SEC) { forget(); continue; }
        if ((last.tries || since(waiting.at) > 3600) && since(last.at) < ADDED_LATER_SEC) continue;
        tried.set(code, { ...last, at: seconds() });
        const answer = await client.call("POST", "/runner/make", { token, body: { code, brief: true } satisfies MakeRequest, signal: over.signal });
        // Stopped, over, or its widget is gone. A 404 without this code can come from a proxy
        if (answer.status === 404 && answer.body?.code === "not_found") forget();
        else if (!isOk(answer)) {
          wait = Math.max(ADDED_MS, waits.next(answer) * 1000);
          break;
        }
        waits.reset();
        const hash = answer.body?.added?.script?.hash;
        const isWaiting = !!answer.body?.waiting;
        if (!hashes.includes(hash) || (isWaiting && last.isOn && last.hash === hash)) continue;
        // It looks itself if the script still waits: he can turn his scripts off at any moment, also during that call
        const { code: exit, out, err } = await program([...self, "finish", code, "--added"], { limitSec: FINISH_SEC, signal: over.signal, isOurs: true });
        if (over.signal.aborted) return;
        const tries = last.hash === hash ? last.tries + 1 : 1;
        // The newer draft can have the same script, and the board wants to hear of it again when that one is added
        const isOn = exit === 0 && isWaiting;
        tried.set(code, { at: seconds(), hash, tries: isOn ? 0 : tries, isOn });
        if (exit !== 0) log(`A script that was added is not started: ${hideKeys(state).hide((out + err).replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ").trim()).slice(0, 500)}`);
        if ((exit === 0 && !isWaiting) || tries >= FINISH_TRIES) forget(hash);
      }
    }
  }

  // --- The open call ---

  async function next() {
    const waits = new Waits(random);
    let cutShort = 0;
    while (!over.signal.aborted) {
      readSettings(); // so a report never says less than the files do
      if (over.signal.aborted) return;
      const call = (nextCall = new AbortController());
      const started = clock.now();
      const body = report(typed, now, sources, items);
      const answer = await client.call("POST", "/runner/next", { token, body, signal: call.signal, limitSec: LIMITS.longPollSec + 15 });
      if (call.signal.aborted) continue;
      let wait = NEXT_MS;
      if (isOk(answer)) {
        for (const item of body.items) if (item.state === "removed") quietly(() => state.forgetItem(item.id)); // now the server knows
        if (Array.isArray(answer.body?.commands)) answer.body.commands.forEach(obey);
        cutShort = answer.status === 204 && clock.now() - started < (LIMITS.longPollSec * 1000) / 2 ? cutShort + 1 : 0;
        if (cutShort < CUT_SHORT) waits.reset();
        else {
          // The server ends the older of two open calls. Without longer waits the two would end each other's for ever.
          wait = waits.next({ status: 0 }) * 1000;
          const text = "Another copy of this machine's runner seems to be running. If this machine was copied from another one, type `vindu pair` here.";
          if (cutShort === CUT_SHORT) log(text);
          now.lastError = { at: seconds(), text };
        }
        reached();
      } else {
        failed(answer);
        wait = waits.next(answer) * 1000;
      }
      await clock.sleep(wait, call.signal);
    }
  }

  /** Only for the copy with this id and this hash: another one of the same name may have come since. */
  function obey(command: Partial<Command> | null) {
    if (command?.kind === "run_action" && command.id) {
      const isReady = !!now.sandbox && !now.sandbox.problem;
      void runAction(command as Command, isReady, { state, account, client, token, clock, random, program, log, signal: over.signal }).catch(() => log("An action stopped with an unexpected error."));
      return;
    }
    if (command?.kind !== "remove_item" || !(command.expiresAt! >= seconds())) return;
    const item = items.find(({ id, sha256 }) => id === command.itemId && sha256 === command.sha256);
    if (!item) return;
    quietly(() => state.forgetItem(item.id));
    log(`${item.name} was removed on the board.`);
  }

  over.signal.addEventListener("abort", () => {
    nextCall.abort();
    wake();
    for (const { stop } of loops.values()) stop.abort();
  });
  log("Started.");
  readSettings();
  save();
  void checked.then((problem) => {
    if (over.signal.aborted) return;
    now.sandbox = { problem };
    save();
    if (problem) return log(`Items are off: ${problem}`); // as the report says already
    settingsText = "";
    readSettings();
  });
  await Promise.all([watchSettings(), push(), next(), startAdded(), repeat(60, clock, over.signal, giveNotice)]);
  signal.removeEventListener("abort", end);
  return now.removed;
}

// --- From a source to the body of a push. The service and "vindu preview" both go through here, so they cannot differ. ---

const everySecOf = ({ everySec }: Source, options: unknown) => (typeof everySec === "number" ? everySec : everySec(options));
const secretsOf = (source: Source, secrets: Secrets, options: unknown): Secrets => Object.fromEntries(secretNames(source, options).filter((s) => Object.hasOwn(secrets, s)).map((s) => [s, secrets[s]]));

type Gather = Pick<Run, "secrets" | "hideKeys" | "log" | "signal"> & Pick<Config, "sources"> & { about: SourceRun; queue: Queue; lastDoc: Map<string, number>; clock: Clock };

const TOO_LARGE = `A definition or a document is larger than one push may be (${LIMITS.pushBytes / 1024} KB), so it is left out. The rest is sent.`;
const onSeqOf = (sources: Config["sources"]) => Object.fromEntries(Object.entries(sources).map(([name, { onSeq }]) => [name, onSeq]));

/** Runs a source once and puts its data into the queue. Gives nothing when the source was stopped meanwhile. */
async function gather(source: Source, { sources, secrets, hideKeys, about, queue, lastDoc, clock, log, signal }: Gather) {
  const { options, content } = sources[source.name];
  const everySec = everySecOf(source, options);
  const slotOf = (time: number) => Math.floor(time / everySec) * everySec;
  const minute = Math.floor(clock.now() / 60_000) * 60;
  const { memory, note, problem, ...data } = await source.collect({
    now: minute,
    slot: slotOf(minute),
    since: about.lastOk === undefined ? undefined : slotOf(about.lastOk),
    options,
    content,
    secrets,
    memory: about.memory,
    hideKeys,
    log,
    signal,
  });
  if (signal.aborted) return;
  // Not the minute, and never the same second twice: the server skips a document that is not newer than the last one.
  // A last one too far ahead was refused, so it does not count: the clock was wrong and is right again.
  const seconds = Math.floor(clock.now() / 1000);
  const snapshots = data.snapshots?.map((s) => {
    const last = lastDoc.get(s.key) ?? 0;
    return { ...s, ts: last > seconds + LIMITS.pointMaxAheadSec ? seconds : Math.max(seconds, last + 1) };
  });
  for (const { key, ts } of snapshots ?? []) lastDoc.set(key, ts);
  queue.add({ ...data, snapshots }, clock.now());
  // The queue drops what does not fit
  const isAllSent = [...(data.definitions ?? []), ...(snapshots ?? [])].every((item) => fits(item, onSeqOf(sources)));
  return { minute, memory, note, problem: isAllSent ? problem : new SourceProblem(problem?.state ?? "error", problem ? `${problem.message} ${TOO_LARGE}` : TOO_LARGE) };
}

/** The text of an error that a source did not expect can hold a value or a path, so it is not shown. */
const problemOf = (error: unknown) => (error instanceof SourceProblem ? error : new SourceProblem("error", `The source stopped with an unexpected error (${error instanceof Error ? error.name : "unknown"}).`));

const nextPush = (queue: Queue, { sources }: Pick<Config, "sources">, clock: Clock) => queue.take(clock.now(), onSeqOf(sources));

/**
 * For "vindu preview": what the service would push after its first run of these sources on a new pairing, and what each says
 * about it. `memory` is what they remember. Sends and stores nothing.
 */
export async function preview({ sources, config, secrets, hideKeys, memory, clock }: Pick<Run, "hideKeys"> & { sources: Source[]; config: Pick<Config, "sources">; secrets: Secrets; memory: Record<string, unknown>; clock: Clock }) {
  const queue = new Queue();
  const lastDoc = new Map<string, number>();
  const { signal } = new AbortController();
  const said: Record<string, string | undefined> = {};
  await Promise.all(
    sources.map(async (source) => {
      const { name } = source;
      try {
        const done = await gather(source, { sources: config.sources, secrets: secretsOf(source, secrets, config.sources[name].options), hideKeys, about: { memory: memory[name] }, queue, lastDoc, clock, log: () => {}, signal });
        said[name] = done?.problem?.message ?? done?.note;
      } catch (error) {
        said[name] = problemOf(error).message;
      }
    }),
  );
  const pushes: Batch[] = [];
  for (let push; (push = nextPush(queue, config, clock)); queue.sent(push, () => false)) pushes.push(push);
  return { pushes, said };
}

/** A full disk or a file that cannot be read must not stop the service. */
function quietly<T>(action: () => T): T | undefined {
  try {
    return action();
  } catch {
    return undefined;
  }
}
