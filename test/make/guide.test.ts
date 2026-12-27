// "vindu guide" prints our public page as it is now. A server on this machine stands in for GitHub.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { newHome } from "../core/helpers";

setDefaultTimeout(60_000);

const cleanUp: (() => unknown)[] = [];
afterEach(async () => {
  for (const end of cleanUp.splice(0)) await end();
});

const ENTRY = join(import.meta.dir, "../../src/cli.ts");
const PAGE = "---\nname: vindu\n---\n\n# A page\n\n\tRun `vindu keys`. é 你\n";
const sentence = (address: string) => ({ code: 1, out: `The guide could not be read, so open ${address} yourself, or run the same command again with permission to use the network.\n` });

function site(answer: () => Response, hostname = "127.0.0.1") {
  const requests: unknown[] = [];
  const server = Bun.serve({ port: 0, hostname, idleTimeout: 60, fetch: (request) => (requests.push([request.method, request.url, request.headers.get("authorization"), request.headers.get("cookie")]), answer()) });
  cleanUp.push(() => server.stop(true));
  return { address: `http://${hostname}:${server.port}/SKILL.md`, requests, server };
}

/** On a machine that was never paired */
async function guide(address: string, waitMs = 0) {
  const home = newHome();
  const child = Bun.spawn([process.execPath, ENTRY, "guide"], { env: { PATH: "/usr/bin:/bin", HOME: home, VINDU_GUIDE_URL: address }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  await Bun.sleep(waitMs);
  const [out, err] = await Promise.all([child.stdout.text(), child.stderr.text()]);
  const code = await child.exited;
  expect(existsSync(join(home, ".vindu"))).toBe(false);
  return { code, out: out + err };
}

test("the page, and nothing of the customer is sent", async () => {
  const { address, requests } = site(() => new Response(PAGE));
  expect(await guide(address)).toEqual({ code: 0, out: PAGE });
  expect(requests).toEqual([["GET", address, null, null]]);
});

test("all of a long page, also into a pipe that reads late", async () => {
  const long = `${"A line of the page.\n".repeat(10_000)}The end.\n`;
  expect(await guide(site(() => new Response(long)).address, 1_000)).toEqual({ code: 0, out: long });
});

test("control and hidden characters are taken out, line breaks and tabs stay", async () => {
  const page = "one\r\n\ttwo \u001b[2Jthree\u202e\u0007\u200b\u{e0041} four\u009b\n";
  expect((await guide(site(() => new Response(page)).address)).out).toBe("one\n\ttwo [2Jthree four\n");
});

test("not there, an error or an empty page: one sentence with the address", async () => {
  for (const answer of [() => new Response("404: Not Found", { status: 404 }), () => new Response(PAGE, { status: 500 }), () => new Response(""), () => new Response("\n")]) {
    const { address } = site(answer);
    expect(await guide(address)).toEqual(sentence(address));
  }
});

test("no network", async () => {
  const { address, server } = site(() => new Response(PAGE));
  await server.stop(true);
  expect(await guide(address)).toEqual(sentence(address));
});

test("larger than 200 KB: nothing of it is printed, and the rest is not read", async () => {
  const { address } = site(() => new Response("x".repeat(200 * 1024 + 1)));
  expect(await guide(address)).toEqual(sentence(address));
  let sent = 0;
  const endless = site(() => new Response(new ReadableStream({ pull: async (stream) => { await Bun.sleep(1); stream.enqueue(new Uint8Array(64 * 1024)); sent++; } })));
  expect(await guide(endless.address)).toEqual(sentence(endless.address));
  expect(sent).toBeLessThan(100);
});

test("a redirect to another host is not followed", async () => {
  const other = site(() => new Response(PAGE), "localhost");
  for (const status of [301, 302, 307]) {
    const { address } = site(() => Response.redirect(other.address, status));
    expect(await guide(address)).toEqual(sentence(address));
  }
  expect(other.requests).toEqual([]);
});

test("a page that never ends is given up after 10 seconds", async () => {
  const { address } = site(() => new Response(new ReadableStream({ start: (stream) => stream.enqueue(new TextEncoder().encode("---\n")) })));
  const start = Date.now();
  expect(await guide(address)).toEqual(sentence(address));
  expect(Date.now() - start).toBeWithin(9_000, 20_000);
});

test("the address for tests is only one of this machine", async () => {
  const other = site(() => new Response(PAGE), "localhost");
  for (const address of [other.address, other.address.replace("localhost", "127.0.0.1@localhost"), "https://127.0.0.1/SKILL.md", "file:///etc/hosts", "", "SKILL.md"]) {
    expect(await guide(address)).toEqual({ code: 1, out: "VINDU_GUIDE_URL is for tests and takes only an address of http://127.0.0.1.\n" });
  }
  expect(other.requests).toEqual([]);
});
