import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkItem, checkPlaces, visible } from "../../src/items";
import { BUILT_IN_SOURCES } from "../../src/protocol";
import { newHome } from "../core/helpers";
import { action, booksFolder, collector, text } from "./helpers";

describe("what cannot be seen is shown as a code", () => {
  const kinds: [string, string, string][] = [
    ["a control character", "\x1b[2J", "\\u{1B}[2J"],
    ["a zero", "\0", "\\u{0}"],
    ["a carriage return", "good\rbad", "good\\u{D}bad"],
    ["a C1 control character", "\x9b", "\\u{9B}"],
    ["right-to-left", "\u202eabc\u2066", "\\u{202E}abc\\u{2066}"],
    ["a right-to-left mark", "\u200f", "\\u{200F}"],
    ["a space without width", "a\u200bb", "a\\u{200B}b"],
    ["a byte order mark", "\ufeffa", "\\u{FEFF}a"],
    ["another kind of space", "a\u00a0b\u3000", "a\\u{A0}b\\u{3000}"],
    ["a line separator", "\u2028", "\\u{2028}"],
    ["an invisible letter", "\u3164\u115f\u2800", "\\u{3164}\\u{115F}\\u{2800}"],
    ["a tag, which is two units long", "\u{e0041}", "\\u{E0041}"],
    ["a variation selector", "a\ufe0f\u{e0100}", "a\\u{FE0F}\\u{E0100}"],
    ["a private character", "\ue000", "\\u{E000}"],
  ];
  for (const [what, hidden, shown] of kinds)
    test(what, () => {
      expect(visible(hidden)).toBe(shown);
      const inManifest = text({ ...collector, read: [`~/a${hidden}b`] });
      expect(visible(inManifest)).not.toMatch(/(?![ \t\n])[\p{C}\p{Z}]/u);
    });
  test("everything else stays as it is", () => {
    const plain = "const a = `é 日本 😀`;\n\tif (a) {}\n";
    expect(visible(plain)).toBe(plain);
  });
});

describe("the manifest", () => {
  const problem = (manifest: object | string, from = manifest as { kind: string; name: string }) => {
    const checked = checkItem(typeof manifest === "string" ? manifest : text(manifest), { kind: from.kind, name: from.name } as any);
    return "problem" in checked ? checked.problem : undefined;
  };

  test("a right one passes, and gives the two parts as they came", () => {
    expect(checkItem(text(collector, " x\n---\ny "), collector)).toEqual({ manifest: collector, code: " x\n---\ny " });
    expect(problem(action)).toBeUndefined();
    expect(problem({ ...collector, hosts: ["api.example.com"], secrets: ["SHOP_KEY"], everySec: 60 })).toBeUndefined();
  });

  const { everySec: _, ...noEverySec } = collector;
  const wrong: [string, object][] = [
    ["another field", { ...collector, exec: true }],
    ["a field that is missing", noEverySec],
    ["a field of the other kind", { ...action, everySec: 60 }],
    ["more often than once a minute", { ...collector, everySec: 59 }],
    ["half a second", { ...collector, everySec: 60.5 }],
    ["an interval as text", { ...collector, everySec: "3600" }],
    ["a version that is no number", { ...collector, version: "1" }],
    ["folders as one text", { ...collector, read: "~/notes" }],
    ["a folder that is no text", { ...collector, read: [1] }],
    ["no output", { ...collector, output: [] }],
    ["an output of another name", { ...collector, output: [{ key: "reading.finished", type: "series" }] }],
    ["an output that only starts alike", { ...collector, output: [{ key: "reading_list_2.finished", type: "series" }] }],
    ["an output that breaks the key rule", { ...collector, output: [{ key: "reading_list.Finished", type: "series" }] }],
    ["an output twice", { ...collector, output: [collector.output[0], collector.output[0]] }],
    ["an output of no known type", { ...collector, output: [{ key: "reading_list.finished", type: "text" }] }],
    ["an output with another field", { ...collector, output: [{ key: "reading_list.finished", type: "series", class: "normal" }] }],
    ["a wrong unit", { ...collector, output: [{ key: "reading_list.finished", type: "series", unit: "US $" }] }],
    ["a secret in small letters", { ...collector, secrets: ["shop_key"] }],
    ...["*.example.com", "example.com:8443", "https://example.com", "example.com/path", "93.184.216.34", "[::1]", "localhost", "API.example.com", "exa mple.com", "example.com."].map((host): [string, object] => [`the host ${host}`, { ...collector, hosts: [host] }]),
    ...["google.com", "www.google.com", "www.google.co.uk", "gmail.com", "sheets.googleapis.com", "x.googleusercontent.com"].map((host): [string, object] => [`the Google host ${host}`, { ...collector, hosts: [host] }]),
    ...(["read", "hosts", "secrets", "output"] as const).map((list): [string, object] => [`an action with ${list}`, { ...action, [list]: collector.output.map(() => "~/x") }]),
  ];
  for (const [what, manifest] of wrong) test(`refused: ${what}`, () => expect(problem(manifest)).toBeString());

  test("refused: the name of a source that is built in", () => {
    for (const source of BUILT_IN_SOURCES) {
      const name = source.replaceAll("_", "-");
      expect(problem({ ...collector, name, output: [{ key: `${source}.x`, type: "series" }] })).toContain("built in");
    }
  });

  test("refused: a text that says another name or kind than the server did", () => {
    expect(problem(collector, { kind: "collector", name: "other" })).toBeString();
    expect(problem(collector, { kind: "action", name: "reading-list" })).toBeString();
  });

  test("refused: no manifest, half a manifest, or one that is no object", () => {
    for (const bad of ["", "console.log(1)", "\n---\nx", "{\n---\nx", "[]\n---\nx", "null\n---\nx", "3\n---\nx"]) expect([bad, problem(bad, collector)]).toEqual([bad, expect.any(String)]);
  });

  test("a problem never repeats a text of the manifest", () => {
    for (const manifest of [{ ...collector, marked_field: 1 }, { ...collector, hosts: ["marked.example.com:1"] }, { ...collector, read: ["marked"] }]) expect(problem(manifest) ?? "").not.toContain("marked");
  });
});

describe.each(["darwin", "linux"] as const)("folders on %s", (platform) => {
  let home = "";
  beforeEach(() => void (home = newHome()));
  const problem = (folder: string) => checkPlaces({ ...collector, read: [folder] }, { home, platform, secrets: {} });
  const make = (path: string) => mkdirSync(join(home, path), { recursive: true });

  test("one of the owner's own passes, also through a link and as a whole path", () => {
    booksFolder(home);
    symlinkSync(join(home, "notes"), join(home, "link"));
    for (const folder of ["~/notes/books", "~/notes/books/", "~/link/books", join(home, "notes")]) expect([folder, problem(folder)]).toEqual([folder, undefined]);
  });

  test("the whole disk, the home folder and ~/Library are refused", () => {
    make("Library/Something");
    for (const folder of ["/", "~", "~/", home, join(home, ".."), "~/Library", "~/library", "~/Library/Something", "/etc", "/dev", "/var/mail", "/System", "/System/Volumes/Data", `/System/Volumes/Data${home}`]) expect([folder, problem(folder)]).toEqual([folder, expect.any(String)]);
  });

  test("a denied one is refused, and what is in it, and what holds it, whether it is there or not", () => {
    for (const folder of [".ssh", ".aws/sso", ".vindu/items", ".config/gcloud", ".config/gh", ".codex/sessions", ".claude", ".mozilla/firefox"]) {
      make(folder);
      expect([folder, problem(`~/${folder}`)]).toEqual([folder, expect.any(String)]);
    }
    make(".local/share/other");
    expect(problem("~/.local/share")).toBeString(); // the key ring would be in it
    expect(problem("~/.local/share/other")).toBeUndefined();
    make(".sshfs");
    expect(problem("~/.sshfs")).toBeUndefined();
  });

  test.each([
    ["browsers", [".config/google-chrome-beta", ".config/google-chrome-unstable/Default", ".config/microsoft-edge-dev", ".config/mozilla/firefox", ".config/vivaldi", ".config/vivaldi-snapshot", ".config/opera", ".librewolf"]],
    ["mail", [".config/evolution", ".local/share/evolution/mail", ".cache/evolution", "Mail", "Maildir/new"]],
    ["credential stores", [".local/share/kwalletd", ".local/share/keyrings"]],
    ["cloud tools", [".config/stripe", ".config/containers", ".config/heroku", ".config/hcloud", ".oci", ".fly", ".cloudflared"]],
    ["second profiles of AI tools", [".claude1/projects", ".codex1"]],
  ])("refused: %s", (_, folders) => {
    for (const folder of folders) {
      make(folder);
      expect([folder, problem(`~/${folder}`)]).toEqual([folder, expect.any(String)]);
    }
  });

  test("a folder that a second profile links to is refused", () => {
    make("dotfiles/claude1");
    symlinkSync(join(home, "dotfiles/claude1"), join(home, ".claude1"));
    expect(problem("~/dotfiles/claude1")).toBeString();
  });

  test("a link into a denied one is refused, and a folder that a denied one links to", () => {
    for (const folder of [".ssh/keys", "fine", "dotfiles/aws"]) make(folder);
    symlinkSync(join(home, ".ssh/keys"), join(home, "fine/link"));
    symlinkSync(join(home, "dotfiles/aws"), join(home, ".aws"));
    for (const folder of ["~/fine/link", "~/dotfiles/aws", "~/dotfiles"]) expect([folder, problem(folder)]).toEqual([folder, expect.any(String)]);
    expect(problem("~/fine")).toBeUndefined();
  });

  test("a folder that is not there, a file, and a path that goes back or has no start are refused", () => {
    booksFolder(home);
    writeFileSync(join(home, "file"), "");
    for (const folder of ["~/nothing", "~/file", "~/notes/../notes", "~/./notes", "~//notes", "notes", "", "~other/notes", "~/notes\n", "~/notes/\u202ebooks"]) expect([folder, problem(folder)]).toEqual([folder, expect.any(String)]);
  });

  test("a missing secret is named with what to type", () => {
    booksFolder(home);
    const needs = { ...collector, secrets: ["SHOP_KEY", "constructor".toUpperCase()] };
    expect(checkPlaces(needs, { home, platform, secrets: { CONSTRUCTOR: "x" } })).toContain("vindu secret set SHOP_KEY");
    expect(checkPlaces(needs, { home, platform, secrets: { SHOP_KEY: "x", CONSTRUCTOR: "x" } })).toBeUndefined();
  });
});
