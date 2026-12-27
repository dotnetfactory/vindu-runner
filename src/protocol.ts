// What the runner and the server say to each other: types, limits and rules, each written once.
// The web app imports this file. It imports nothing and uses only the language itself, so it works on both sides.
// Types describe a well-formed body. They check nothing at run time: a receiver still checks what comes in.
// "From M3" and "From M4" mark what is defined now and used later.
// Times are whole Unix seconds. Every route is under /api/v1.

/** Same as "version" in package.json. The board does not use it for the update notice, see PUBLISHED_RUNNER in the web app. */
export const RUNNER_VERSION = "0.1.7";

// --- Limits ---

export const LIMITS = {
  // push
  pushBytes: 256 * 1024,
  pushPoints: 500,
  pushDefinitions: 500,
  labelChars: 80,
  /** Bytes of the document's JSON text, not characters. */
  docBytes: 64 * 1024,
  docDepth: 6,
  /** Different field paths in one document. */
  docPaths: 100,
  pointMaxAgeSec: 30 * 86_400,
  pointMaxAheadSec: 5 * 60,
  intervalMinSec: 60,
  intervalMaxSec: 86_400,

  // runner/make/add
  /** Bytes of the JSON text of `data`. With 100 KB of code the whole body stays under 300 KB, where the web app cuts it off. */
  draftDataBytes: 128 * 1024,

  // runner/next
  nextBytes: 64 * 1024,
  longPollSec: 25,
  /** After a 402 the runner asks again so often. The board tells whoever just paid that a machine is back within this time. */
  unpaidWaitSec: 5 * 60,

  // From M3
  /** So long after the click an action can start. */
  runActionLifetimeSec: 5,
  removeItemLifetimeSec: 7 * 86_400,
  collectorMinEverySec: 60,
  collectorRunSec: 30,
  collectorMemoryBytes: 256 * 1024 * 1024,
  actionRunSec: 10 * 60,
  actionMemoryBytes: 1024 * 1024 * 1024,
} as const;

// --- Names ---
// The rules take any value, because a body can hold anything.

const matches = (pattern: RegExp, value: unknown): value is string => typeof value === "string" && pattern.test(value);

/** A field name in a document, one part of a key, a source, or an errorClass. */
export const isField = (value: unknown): value is string => matches(/^[a-z][a-z0-9_]{0,39}$/, value);

/** A key as it is sent: 2 to 4 parts with dots, such as "machine.cpu_pct". The server adds the origin. */
export const isKey = (value: unknown): value is string => matches(/^[a-z][a-z0-9_]{0,39}(\.[a-z][a-z0-9_]{0,39}){1,3}$/, value);

export const isUnit = (value: unknown): value is string => matches(/^[a-z][a-z0-9_]{0,19}$/, value);

/** An origin (the name of a machine or a push key) or the name of an item. */
export const isName = (value: unknown): value is string => matches(/^[a-z][a-z0-9-]{0,39}$/, value);

/** The source of a valid key: its first part. */
export const sourceOf = (key: string): string => key.split(".", 1)[0];

// --- Tokens and senders ---

export const TOKEN_PREFIXES = {
  device: "vdd_", // main and deep; the server knows the role
  pushKey: "vdk_",
  share: "vds_", // From M4
  screen: "vdt_", // From M4
  pairing: "vdp_", // the secret of pair/status
} as const;

export type Sender = "main" | "deep" | "push_key";

/** Personal sources on a Mac. Only the deep token sends them. From M4. */
export const DEEP_SOURCES: readonly string[] = ["mail", "messages", "safari", "app_usage"];

/** Those of DEEP_SOURCES that this version has. The command, the cards and the Mac app read it. Empty: no second program. */
export const MAC_SOURCES_SHIPPED: readonly string[] = [];

/** Sources with a meaning of their own, also those that come later. No collector may have one of these names. */
export const BUILT_IN_SOURCES: readonly string[] = ["machine", "ai_tools", "git", "script", "github", "stripe", "analytics", "calendar", "unread", "health", ...DEEP_SOURCES];

/**
 * How the customer turns on each source that everybody can have now, for his AI and for the pages of the site. `first`: what comes before the commands, which
 * the steps in the help explain. `other`: the service, where the name of the source does not say it.
 */
export const TURN_ON: Record<string, { commands: string[]; first?: string; other?: string }> = {
  machine: { commands: ["vindu source on machine"] },
  ai_tools: { commands: ["vindu source on ai_tools"] },
  git: { commands: ["vindu source on git --folder ~/src"] },
  github: { first: "Get gh first, if you do not have it.", commands: ["gh auth login", "vindu source on github"] },
  stripe: { first: "First make a key that can only read. The steps show how.", commands: ["vindu secret set STRIPE_KEY", "vindu source on stripe"] },
  analytics: {
    other: "Google Analytics", first: "First make a key. The steps show how. In the commands, key.json is its file and <id> your property ID.",
    commands: ["vindu secret set ANALYTICS_KEY < key.json", "vindu source on analytics --property <id>"],
  },
};

/** Whether this sender may push this source. If not: "not_allowed". Health also needs consent, which the server checks. */
export function maySend(sender: Sender, source: string): boolean {
  if (sender === "push_key") return true;
  if (sender === "deep") return DEEP_SOURCES.includes(source);
  return source !== "health" && !DEEP_SOURCES.includes(source);
}

/** The body of every error answer. */
export type ErrorResponse = { error: string; code: string };

// --- POST /push ---

export type KeyType = "series" | "latest";
/** A sender can raise normal to content only, never lower it. health belongs to the keys of the source health. */
export type KeyClass = "normal" | "content" | "health";

/** The class that a key has whatever its sender says. The server uses it when a key arrives. */
export function knownClass(key: string): KeyClass {
  const source = sourceOf(key);
  if (source === "health") return "health";
  return DEEP_SOURCES.includes(source) || key === "calendar.events" ? "content" : "normal";
}

export type Definition = {
  key: string;
  type: KeyType;
  unit?: string;
  class?: KeyClass;
  /** Shown on the board, never sent to the AI. */
  label?: string;
  intervalSec?: number;
};
export type Point = { key: string; ts: number; value: number };
/** What a field of a document holds. "mixed": more than one of them */
export type FieldType = "string" | "number" | "boolean" | "null" | "mixed";
export type Snapshot = { key: string; ts: number; doc: Record<string, unknown> };

/** All values of the text fields of our sources that have fixed ones, by key and path. The source sends no others, and the AI that builds a widget is told them. */
export const FIELD_VALUES = {
  "machine.services items[].state": ["failed", "running", "idle"],
  "github.runs items[].state": ["running", "passed", "failed", "other"],
} as const;

/** `sources`: machines only. The `onSeq` of each source in this push, so the server knows data from before a deletion. */
export type PushRequest = { definitions?: Definition[]; points?: Point[]; snapshots?: Snapshot[]; sources?: Record<string, number> };

export const REFUSED_REASONS = [
  "bad_key",
  "bad_unit",
  "bad_type",
  "type_changed",
  "unknown_key", // the sender sends its definitions again
  "key_limit",
  "consent_required",
  "source_off", // deleted; turn it on again at the machine
  "bad_timestamp",
  "bad_value",
  "bad_field", // also a document that is too deep or has too many fields
  "too_large",
  "not_allowed",
] as const;
export type RefusedReason = (typeof REFUSED_REASONS)[number];

export type PushResponse = { accepted: number; skipped: number; refused: { key: string; reason: RefusedReason }[] };

// --- DELETE /sources/[origin]/[source] --- no request body

/** `blocked` is false for a push key's source. */
export type DeleteSourceResponse = { deletedKeys: number; blocked: boolean };

// --- POST /pair ---

export type PairRequest =
  | { kind: "device"; hostname: string; os: "macos" | "linux"; arch: "arm64" | "x64"; runnerVersion: string }
  | { kind: "screen" }; // From M4

/** A person types `userCode`. The machine polls with `secret`. */
export type PairResponse = { userCode: string; secret: string; url: string; expiresInSec: number };

// --- POST /pair/status --- every 2 seconds

export type PairStatusRequest = { secret: string };

export type PairStatusResponse =
  | { status: "pending" }
  | { status: "expired" }
  | { status: "confirmed"; deviceId: string; name: string; email: string; accountId: string; tokens: { main: string; deep?: string } } // deep on macOS only
  | { status: "confirmed"; screenId: string; name: string; token: string }; // From M4

// --- POST /runner/next --- 204 when nothing came within LIMITS.longPollSec

export const SOURCE_STATES = ["on", "off", "permission_needed", "unavailable", "error"] as const;
export type SourceState = (typeof SOURCE_STATES)[number];

/** `content`: text may leave the machine. `onSeq` is the Unix second when the source was turned on, always higher than before. */
export type SourceReport = { name: string; state: SourceState; content: boolean; onSeq: number };

/** An item that the owner approved here. `changed`: the copy on the machine is lost or another one. `removed`: deleted here, until the server has this report. From M3. */
export type ItemReport = { id: string; name: string; sha256: string; state: "approved" | "changed" | "unavailable" | "removed" };

export type NextRequest = {
  runnerVersion: string;
  sandboxOk: boolean;
  sources: SourceReport[];
  /** Empty before M3. */
  items: ItemReport[];
};

/** Meant for the item with this id and hash together. `name` is for the log. From M3. */
export type Command = { id: string; kind: "run_action" | "remove_item"; itemId: string; name: string; sha256: string; expiresAt: number };

/** From M3. Before that the answer is always 204. */
export type NextResponse = { commands: Command[] };

// --- POST /runner/result --- From M3. Answers 204

/** `started` asks whether the action may start: 204 is yes, 409 `expired` is no. The others are the end. */
export const RESULT_STATUSES = ["started", "ok", "failed", "timeout", "refused"] as const;
export type ResultStatus = (typeof RESULT_STATUSES)[number];

/** Never holds output or error text. `errorClass` follows isField. */
export type ResultRequest = { commandId: string; status: ResultStatus; exitCode?: number; durationMs?: number; errorClass?: string };

// --- GET /runner/items, POST and DELETE /runner/items/[id] --- From M3

export type ItemKind = "collector" | "action";

/** `payload` is the exact text that is hashed and shown. */
export type Item = { id: string; kind: ItemKind; name: string; payload: string; sha256: string; state: "waiting" | "approved" };
export type ItemsResponse = Item[];

/** Answers 204, or 409 `changed` when the hash is not the item's or the item is already decided otherwise. DELETE has no body and answers 202. */
export type ItemDecisionRequest = { sha256: string; state: "approved" | "rejected" };

// --- POST /runner/make, /runner/make/new, /runner/make/add and /runner/make/board --- main token only: "vindu keys", "vindu add", "vindu finish" and "vindu board"
// A widget is a folder on one machine. The server gives the folder a code, and only that machine can use it. 404 for every code that
// does not work here: unknown, of another account or machine, over a day old without a widget, or its widget was removed. An AI reads
// what the runner prints, so the runner writes the sentences itself and checks the form of each name.

/** `connected`: only "vindu finish" sends it, when the script of `added` runs here: its hash. The board then says no more that a step is left.
 * `brief`: `keys` and `boards` may stay empty. Without `code`: only the machine, its keys and its boards. */
export type MakeRequest = { code?: string; connected?: string; brief?: true };

/** For a new folder, before its widget is sent: with the code in the folder, a second try after a lost answer makes no second widget. */
export type MakeNewRequest = { boardId: string };
export type MakeNewResponse = { code: string };

/** A new board, behind the others, or the one that has this name already, large and small letters alike. 409 `limit_reached` when the account has the most. */
export type MakeBoardRequest = { name: string };
export type MakeBoardResponse = { board: KnownBoard };
/** `widgets`: how many it has */
export type KnownBoard = { id: string; name: string; widgets: number };

/** The script of a widget: a name for isField, the SHA-256 of its file in small hex, and how often it runs, 1 to 1440 minutes. Its text stays on the machine. */
export type MakeScript = { name: string; hash: string; everyMin: number };

/** What an AI learns about a key of the account, never a value, a label or a hostname. `name` has the machine or push key in front: "studio/machine.cpu_pct" */
export type KnownKey = { name: string; type: KeyType; unit: string | null; fields: { path: string; type: FieldType }[] | null };

/**
 * `machine`: the name of this one, which stands before "/" in the keys of its scripts. `keys`: all of the account, those with the
 * newest data first. `boards`: all of the account, in their order. `boardId`: where the widget of the code is, or will be.
 * `added`: the widget of the code, with its size, which stays, and its script.
 */
export type MakeResponse = { machine: string; keys: KnownKey[]; boards: KnownBoard[]; boardId?: string; added?: { w: number; h: number; script?: MakeScript } };

/**
 * Puts the widget of the code on its board at once, or makes this the next version of it. Then its title, place, size and board stay:
 * only the customer changes those. `script` and `data` come together. `data` is what one run printed, with full keys as in a push:
 * "script.<name>.<key>". It is checked and not kept.
 */
export type MakeAddRequest = {
  code: string;
  widget: { title: string; w: number; h: number; css: string; html: string; js: string; keys: string[] };
  script?: MakeScript;
  data?: PushRequest;
};
/** `isNew`: false when it changed the widget that was there */
export type MakeAddResponse = { board: { id: string; name: string }; title: string; isNew: boolean };
/** 422 `bad_draft`: what the AI has to repair. Nothing was changed. */
export type MakeProblemsResponse = ErrorResponse & { problems: string[] };

// --- The text of an item --- From M3
// A JSON manifest, one line with ---, then the code or command. JSON text cannot hold such a line inside a string, so
// the first one always ends the manifest.

export type Manifest = {
  name: string;
  version: number;
  /** Folders. */
  read: string[];
  /** Network hosts. */
  hosts: string[];
  /** Names set with `vindu secret set`, passed as environment variables. */
  secrets: string[];
  output: Pick<Definition, "key" | "type" | "unit">[];
} & ({ kind: "collector"; everySec: number } | { kind: "action" });

export const ITEM_SEPARATOR = "\n---\n";

/** The two parts exactly as they came, or null when there is no manifest or no separator. */
export function splitItem(text: string): { manifest: string; code: string } | null {
  const at = text.indexOf(ITEM_SEPARATOR);
  return at > 0 ? { manifest: text.slice(0, at), code: text.slice(at + ITEM_SEPARATOR.length) } : null;
}
