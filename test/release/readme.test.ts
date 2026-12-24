// The README may only claim what is in this version.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAC_SOURCES_SHIPPED } from "../../src/protocol";
import { sandbox } from "../../src/sandbox";
import { sources } from "../../src/sources";
import { macSources } from "../../src/sources/mac";

const README = readFileSync(join(import.meta.dir, "../../README.md"), "utf8");

test("the README lists the sources of this version, with the commands that turn them on", () => {
  const rows = [...README.matchAll(/^\| `(\w+)` \|.*\| (.*) \|$/gm)].map(([, name, on]) => [name, on]);
  const all = process.platform === "darwin" ? sources : [...sources, ...macSources({ platform: "darwin" })];
  expect(rows).toEqual(all.map(({ name, onByDefault, usage }) => [name, onByDefault ? "On from the start" : `\`${usage}\``]));
});

test("the README names collectors, actions and the sandbox only when this version has them", () => {
  if (sandbox.isMissing) expect(README).not.toMatch(/sandbox|collector|\bactions?\b|approve/i);
});

test("the README names the second app and what it reads only when this version has it", () => {
  if (!MAC_SOURCES_SHIPPED.length) expect(README).not.toMatch(/Vindu ?Personal|Safari/);
});

test("the README claims no safety that is not there", () => {
  expect(README).not.toMatch(/\bsecure\b|end-to-end|-grade|signed releases|never leaves? your/i);
});

test("the README says that the name of a repository's folder is sent, as the git source does", () => {
  const notSent = /^- \*\*Not sent:\*\* (.*)$/m.exec(README)![1];
  expect(notSent).toMatch(/name of a repository's own folder is sent/);
});
