import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import ts from "typescript";
import pkg from "../package.json";
import { sources } from "../src/sources";
import {
  BUILT_IN_SOURCES,
  isField,
  isKey,
  isName,
  isUnit,
  ITEM_SEPARATOR,
  knownClass,
  LIMITS,
  maySend,
  REFUSED_REASONS,
  RESULT_STATUSES,
  RUNNER_VERSION,
  SOURCE_STATES,
  sourceOf,
  splitItem,
  TOKEN_PREFIXES,
  type Command,
  type Item,
  type ItemDecisionRequest,
  type ItemReport,
  type NextRequest,
} from "../src/protocol";

const FILE = join(import.meta.dir, "../src/protocol.ts");

describe("the file itself", () => {
  test("imports nothing", async () => {
    const info = ts.preProcessFile(await Bun.file(FILE).text());
    expect(info.importedFiles).toEqual([]);
    expect([...info.referencedFiles, ...info.typeReferenceDirectives, ...info.libReferenceDirectives]).toEqual([]);
  });

  // Compiled with the bare language: no Bun, Node or browser types. Buffer, fetch, URL or console would be unknown names.
  test("uses nothing that exists only in Bun, Node or a browser", () => {
    const program = ts.createProgram([FILE], { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, lib: ["lib.es2022.d.ts"], types: [] });
    expect(ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);
  });

  test("RUNNER_VERSION is the version of the package", () => {
    expect(RUNNER_VERSION).toBe(pkg.version);
  });
});

const long = (n: number) => "a".repeat(n);

describe("names", () => {
  test("a field name has 1 to 40 characters", () => {
    for (const ok of ["a", long(40), "cpu_pct", "p95"]) expect(isField(ok)).toBe(true);
    for (const bad of ["", long(41), "Cpu", "9a", "_a", "a-b", "a.b", "a b", "a\n", "é"]) expect(isField(bad)).toBe(false);
  });

  test("a key has 2 to 4 parts, each a field name", () => {
    for (const ok of ["a.b", "machine.cpu_pct", "git.repo_3.commits", "a.b.c.d", `${long(40)}.${long(40)}`]) expect(isKey(ok)).toBe(true);
    for (const bad of ["", "a", "a.b.c.d.e", "a..b", ".a.b", "a.b.", `${long(41)}.a`, `a.${long(41)}`, "machine.Cpu", "a.b\n"]) expect(isKey(bad)).toBe(false);
  });

  test("a key never holds an origin or a star", () => {
    for (const bad of ["studio/machine.cpu_pct", "*/machine.cpu_pct", "machine.*"]) expect(isKey(bad)).toBe(false);
  });

  test("a unit has 1 to 20 characters", () => {
    for (const ok of ["a", long(20), "percent"]) expect(isUnit(ok)).toBe(true);
    for (const bad of ["", long(21), "Percent", "%", "km-h"]) expect(isUnit(bad)).toBe(false);
  });

  test("an origin or item name has 1 to 40 characters and takes a dash, not an underscore", () => {
    for (const ok of ["a", long(40), "mac-1", "reading-list"]) expect(isName(ok)).toBe(true);
    for (const bad of ["", long(41), "Mac-1", "1mac", "-a", "mac_1", "a.b", "a/b"]) expect(isName(bad)).toBe(false);
  });

  // Bodies come from the network. A bare regex test would turn undefined into the valid name "undefined".
  test("a value that is not text is refused", () => {
    for (const rule of [isField, isKey, isUnit, isName]) for (const bad of [undefined, null, 1, true, ["a.b"], ["a"], {}]) expect(rule(bad)).toBe(false);
  });

  test("the source is the first part of the key", () => {
    expect(sourceOf("git.repo_3.commits")).toBe("git");
  });
});

test("limits are those of the API contract", () => {
  expect(LIMITS).toEqual({
    pushBytes: 262_144,
    pushPoints: 500,
    pushDefinitions: 500,
    labelChars: 80,
    docBytes: 65_536,
    docDepth: 6,
    docPaths: 100,
    pointMaxAgeSec: 2_592_000,
    pointMaxAheadSec: 300,
    intervalMinSec: 60,
    intervalMaxSec: 86_400,
    draftDataBytes: 131_072,
    nextBytes: 65_536,
    longPollSec: 25,
    unpaidWaitSec: 300,
    runActionLifetimeSec: 5,
    removeItemLifetimeSec: 604_800,
    collectorMinEverySec: 60,
    collectorRunSec: 30,
    collectorMemoryBytes: 268_435_456,
    actionRunSec: 600,
    actionMemoryBytes: 1_073_741_824,
  });
});

test("lists are those of the API contract", () => {
  expect([...REFUSED_REASONS].sort()).toEqual([
    "bad_field", "bad_key", "bad_timestamp", "bad_type", "bad_unit", "bad_value", "consent_required",
    "key_limit", "not_allowed", "source_off", "too_large", "type_changed", "unknown_key",
  ]);
  expect([...SOURCE_STATES].sort()).toEqual(["error", "off", "on", "permission_needed", "unavailable"]);
  expect([...RESULT_STATUSES].sort()).toEqual(["failed", "ok", "refused", "started", "timeout"]);
  expect(TOKEN_PREFIXES).toEqual({ device: "vdd_", pushKey: "vdk_", share: "vds_", screen: "vdt_", pairing: "vdp_" });
});

test("who may send which source", () => {
  const allowed = (sender: Parameters<typeof maySend>[0]) =>
    ["machine", "stripe", "mail", "messages", "safari", "app_usage", "health"].filter((source) => maySend(sender, source));
  expect(allowed("main")).toEqual(["machine", "stripe"]);
  expect(allowed("deep")).toEqual(["mail", "messages", "safari", "app_usage"]);
  expect(allowed("push_key")).toEqual(["machine", "stripe", "mail", "messages", "safari", "app_usage", "health"]);
});

test("the class that is known from the key alone", () => {
  for (const key of ["mail.unread", "messages.a.b", "safari.pages", "app_usage.today", "calendar.events"]) expect(knownClass(key)).toBe("content");
  expect(knownClass("health.steps")).toBe("health");
  for (const key of ["machine.cpu_pct", "calendar.events_today", "calendar.events.count", "unread.account_1", "script.mail.unread", "mailbox.count", "healthy.steps"]) expect(knownClass(key)).toBe("normal");
});

// Checked by tsc: a wrong or missing field, or a word that is missing from a list, does not compile.
test("the M3 shapes are those of the API contract", () => {
  const item = { id: "i1", name: "reading-list", sha256: "ab" };
  const reports: Record<ItemReport["state"], ItemReport> = { approved: { ...item, state: "approved" }, changed: { ...item, state: "changed" }, unavailable: { ...item, state: "unavailable" }, removed: { ...item, state: "removed" } };
  const next: Required<NextRequest> = { runnerVersion: "0.1.0", sandboxOk: false, sources: [], items: Object.values(reports) };
  const command = { id: "c1", itemId: "i1", name: "backup-now", sha256: "ab", expiresAt: 1_798_000_060 };
  const commands: Record<Command["kind"], Command> = { run_action: { ...command, kind: "run_action" }, remove_item: { ...command, kind: "remove_item" } };
  const items: Record<Item["state"], Item> = { waiting: { ...item, kind: "action", payload: "{}", state: "waiting" }, approved: { ...item, kind: "collector", payload: "{}", state: "approved" } };
  const decisions: Record<ItemDecisionRequest["state"], ItemDecisionRequest> = { approved: { sha256: "ab", state: "approved" }, rejected: { sha256: "ab", state: "rejected" } };
  expect([next.items, commands, items, decisions].map((all) => Object.keys(all).length)).toEqual([4, 2, 2, 2]);
});

describe("item text", () => {
  test("splits at the first --- line and changes no byte", () => {
    const manifest = '{\n  "kind": "collector",\n  "name": "reading---list"\n}';
    const code = "\n// \u202E hidden\r\nlet a = 1;\n---\nlet b = 2;  \n---\n\n";
    const text = manifest + ITEM_SEPARATOR + code;
    expect(text.startsWith(`${manifest}\n---\n\n//`)).toBe(true);
    expect(splitItem(text)).toEqual({ manifest, code });
  });

  test("text without a manifest and a separate --- line is refused", () => {
    for (const bad of ["", "{}", "{}---code", "{}\n--- \ncode", "{}\n----\ncode", "---\ncode", "\n---\ncode", "{}\n---"]) expect(splitItem(bad)).toBeNull();
  });
});

test("every source of this runner has a name that no collector may take", () => {
  expect(sources.map(({ name }) => name).filter((name) => !BUILT_IN_SOURCES.includes(name))).toEqual([]);
});
