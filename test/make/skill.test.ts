// SKILL.md, the page that the customer's own AI follows. "vindu guide" reads it from the public repository.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markdown, MAX_CHARS, NEEDS, skill, SKILL_FILE } from "../../scripts/write-skill";
import { widgetRules } from "../../src/guide";
import { visible } from "../../src/items";
import { RUNNER_VERSION } from "../../src/protocol";

const PAGE = readFileSync(SKILL_FILE, "utf8");

describe("SKILL.md", () => {
  test("is what the script writes. After a change: bun scripts/write-skill.ts", () => expect(PAGE).toBe(skill()));

  test("is on the list of public files", () => {
    expect(readFileSync(join(import.meta.dir, "../../scripts/public-files.txt"), "utf8").split("\n")).toContain("runner/SKILL.md");
  });

  test("has the head of a skill, and a person sees first what it is", () => {
    const [, head, rest] = /^---\n([^]*?)\n---\n\n([^]*)$/.exec(PAGE)!;
    const { name, description, ...more } = Bun.YAML.parse(head) as Record<string, string>;
    expect([name, more]).toEqual(["vindu", {}]);
    expect(description).toContain('"use vindu to ..."');
    expect(description.length).toBeLessThan(1_024); // more is refused where somebody installs it as a skill
    const top = rest.slice(0, rest.indexOf("\n## "));
    for (const part of ["# vindu: ", "> Use vindu to create a widget that shows my open pull requests.", "only a summary", "run `vindu guide`"]) expect(top).toContain(part);
  });

  test("fits into one answer of a command, and is printed as it is", () => {
    expect(PAGE.length).toBeLessThan(MAX_CHARS);
    expect(visible(PAGE)).toBe(PAGE);
  });

  test("asks first for a runner that has its commands, and lets the customer install it", () => {
    expect(Bun.semver.order(NEEDS, RUNNER_VERSION)).toBeLessThanOrEqual(0);
    const start = PAGE.slice(PAGE.indexOf("## BEFORE YOU START"), PAGE.indexOf("## WHAT YOU DO"));
    for (const part of ["`vindu --version`", `needs ${NEEDS} or newer`, "~/.local/bin/vindu", "https://vindu.day/dashboard/sources", "which he types himself", "Install nothing yourself", "  curl -fsSL https://github.com/dotnetfactory/vindu-runner/releases/latest/download/install.sh | sh\n"]) expect(start).toContain(part);
  });

  test("names only these commands, and says which the AI runs and which the customer types", () => {
    const named = new Set([...PAGE.matchAll(/(?<![\w/~.-])vindu (--?\w+|guide|keys|board|add|draft|finish|make|preview|source|status|pair|secret|content|approve|items|remove|run|service|skill|uninstall)\b/g)].map(([, name]) => name));
    expect(named).toEqual(new Set(["guide", "--version", "keys", "board", "add", "preview", "source", "secret"]));
    for (const line of ["Run `vindu keys`.", "`vindu keys github`", '`vindu board "Work"`', 'Run `vindu add ~/vindu-widgets/open-prs --board "Home"`', "`vindu source off script`, which he types himself", "type this himself in a terminal window of his own, never here: `vindu secret set SHOP_KEY`", "`vindu preview` would print all data"]) expect(PAGE).toContain(line);
  });

  test("a customer who names no widget gets suggestions first, and nothing is made before he has picked", () => {
    expect(PAGE).toContain("> Use vindu to set up my dashboard.");
    expect(PAGE).toContain("see TO SET UP HIS DASHBOARD");
    const part = PAGE.slice(PAGE.indexOf("## TO SET UP HIS DASHBOARD"), PAGE.indexOf("## WHAT TO ASK"));
    for (const words of [
      "make nothing until he has picked", "gh, git, docker, kubectl, stripe", "never what a program prints", "no files, folders, mail, browser data, shell history, environment variables or settings", "Never print a key",
      "5 to 8 widgets", "one or two boards", "what the script reads", "what goes to vindu", "Suggest only what this computer can do now", "what is missing",
      "no board, no folder and no script", "End as step 7 says, with what each widget sends and the address of each board",
    ]) expect(part).toContain(words);
  });

  // The pages of the site promise the customer that the AI looks only at which programs are installed and signed in
  test("before he has picked, each command about a program prints yes or no and nothing of what the program says", () => {
    const part = PAGE.slice(PAGE.indexOf("## TO SET UP HIS DASHBOARD"), PAGE.indexOf("2. Suggest 5 to 8 widgets"));
    const commands = /```sh\n([^]*?)```/.exec(part)![1].trim().split("\n").map((line) => line.trim());
    expect(commands.map((line) => line.split(" >")[0])).toEqual(["command -v gh", "gh auth status", "docker info", "kubectl version", "stripe whoami"]);
    // Nothing else in this part may name a command of a program
    expect([...part.replace(/```[^]*?```/, "").matchAll(/`([^`]+)`/g)].map(([, code]) => code)).toEqual(["vindu keys", "ls ~/vindu-widgets"]);
    const bin = mkdtempSync(join(tmpdir(), "vindu-skill-"));
    try {
      const run = (line: string, exit?: number) => {
        for (const name of ["gh", "docker", "kubectl", "stripe"]) {
          rmSync(join(bin, name), { force: true });
          if (exit === undefined) continue;
          writeFileSync(join(bin, name), `#!/bin/sh\necho made-up-account\necho made-up-server >&2\nexit ${exit}\n`);
          chmodSync(join(bin, name), 0o755);
        }
        const { stdout, stderr } = Bun.spawnSync(["/bin/sh", "-c", line], { env: { PATH: bin } });
        return `${stdout}${stderr}`;
      };
      for (const line of commands) {
        expect(run(line, 0), line).toBe("yes\n");
        expect(run(line, 1), line).toBe(line.startsWith("command -v") ? "yes\n" : "no\n");
        expect(run(line), line).toBe("no\n"); // the program is not there
      }
    } finally {
      rmSync(bin, { recursive: true });
    }
  });

  test("says what a folder does not know of its widget, and when to type an id", () => {
    const change = PAGE.slice(PAGE.indexOf("## TO CHANGE ONE"), PAGE.indexOf("## THE FILES"));
    for (const part of ["He can have renamed the widget on the board", "in a new chat, tell him before you change a widget that this replaces what he changed on the board himself", "A folder without the file .vindu", "`vindu add` makes a new widget of it: say so before", "a script that you rename or take out of a widget"]) expect(change).toContain(part);
    for (const part of ["He can have renamed or removed it on the board since", "give --board that id and never the name"]) expect(PAGE).toContain(part);
    expect(PAGE).not.toContain("a widget that he has already");
  });

  test("no word is left of codes, drafts and the button", () => {
    expect(PAGE).not.toMatch(/draft|private preview|Add to board|<code>|Replace\b/);
    expect(PAGE).toContain("You need no code and no login, so never ask for one.");
  });
});

describe("the rules as Markdown", () => {
  test("no line and no tag is lost on GitHub", () => {
    const rules = markdown(widgetRules());
    expect(PAGE).toEndWith(`\n\n${rules}\n`);
    expect([...rules.matchAll(/^## (.*)$/gm)].map(([, name]) => name)).toEqual(["DATA", "CODE", "LOOK", "SIZE"]);
    expect([...rules.matchAll(/^ *```(\w*)$/gm)].map(([, name]) => name)).toEqual(["js", "", "css", ""]);
    const prose = PAGE.replace(/^ *```[^]*?^ *```$|`[^`\n]*`/gm, "");
    expect(prose).not.toMatch(/`|<\/?[a-z]+>|^ *[{}#.][^#]*\{/m);
    // Each line is a heading, a paragraph or an item: two lines of text in a row would become one
    expect(prose.slice(prose.indexOf("## DATA")).split("\n").filter((line) => line && !/^(## |- |  - )/.test(line))).toEqual(["Five calls are the only way to anything outside the widget. Each returns a promise."]);
  });
});
