// What a source is.
import { LIMITS, type PushRequest, type SourceState } from "../protocol";
import type { hideKeys } from "../state";

export type Source = {
  /** The first part of each of its keys. Follows isField. */
  name: string;
  /** Seconds between two runs, 60 or more. A function when the owner sets it with an option. */
  everySec: number | ((options: any) => number);
  /** Turned on when a machine is paired for the first time. */
  onByDefault: boolean;
  /** The command that turns it on, with its options, such as "vindu source on git --folder <path>". */
  usage: string;
  /** Has text that leaves the machine only after "vindu content on <name>". */
  hasContent?: boolean;
  /** Names of the secrets it reads, or how they follow from its options. "vindu source remove" forgets them. */
  secrets?: readonly string[] | ((options: any) => readonly string[]);
  /** Whether it reads them with these options. Without this function it always does. */
  needsSecrets?(options: any): boolean;
  /**
   * Turns what was typed after "vindu source on <name>" into the options that are stored and given to collect().
   * `before` holds the stored options, or undefined. Throws an Error whose text says what is wrong and what to type.
   * Without this function the source takes no options.
   */
  options?(args: string[], before: any): unknown;
  /** The options in words, one line each, for "vindu status". They stay on this machine. */
  describe?(options: any): string[];
  /** Runs after the source or its text was turned on by hand on a paired machine, for what the owner must still do. */
  setUp?(): Promise<void>;
  /**
   * One run. It must end by itself, so give every call and every program it starts a time limit. Sources run side by
   * side in one process: wait for slow things, never block. Throws a SourceProblem when it cannot collect.
   */
  collect(run: Run): Promise<Collected>;
};

/** Times are Unix seconds. */
export type Run = {
  /** The start of the current minute: the time of a point that says how things are now. The runner sets the time of a document itself. */
  now: number;
  /** The start of the current interval. Count up to here, because the interval after it is not over. */
  slot: number;
  /** `slot` of the last run that worked, or undefined. Count from here. It can equal `slot`, or be later after the clock went back: then there is nothing to count. */
  since?: number;
  options: any;
  /** Whether text may leave the machine. */
  content: boolean;
  /** The secrets named by the source, as far as they were set. */
  secrets: Record<string, string>;
  /** What the last run that worked returned as `memory`. Stored in run.json. */
  memory: any;
  /** Finds the stored keys in what a program of the owner printed, see state.ts. Missing in "vindu draft", which does that itself. */
  hideKeys?(): ReturnType<typeof hideKeys>;
  /** One line for the local log. "vindu preview" writes none. */
  log(text: string): void;
  /** Ends when the source is turned off or changed. The result is then thrown away. */
  signal: AbortSignal;
};

export type Collected = Omit<PushRequest, "sources"> & {
  memory?: unknown;
  /** A sentence for "vindu status" about a run that worked. Never a value, a label or a secret. */
  note?: string;
  /** Something went wrong, but the rest of this result is good. The source gets this state instead of "on", until the next run: say it again for as long as it is true. */
  problem?: SourceProblem;
};

/** `options` as they are stored for this source */
export const secretNames = ({ secrets }: Source, options: unknown): readonly string[] => (typeof secrets === "function" ? secrets(options) : (secrets ?? []));

/** Why a source cannot collect. "off" is for one that was deleted on the board. The text goes to "vindu status" and the log: never a value, a label or a secret. */
export class SourceProblem extends Error {
  constructor(
    readonly state: Exclude<SourceState, "on">,
    text: string,
  ) {
    super(text);
  }
}

/** A name from outside, at most as long as a label. Without \0 and half an emoji, because Postgres refuses a document with one. */
export const shorten = (text: string, chars: number = LIMITS.labelChars) => text.replaceAll("\0", "").slice(0, chars).replace(/[\ud800-\udbff]$/, "").toWellFormed();
