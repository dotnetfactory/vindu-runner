import { expect, onTestFinished, test } from "bun:test";
import { connect, createServer, type Socket } from "node:net";
import { unread } from "../../src/sources/unread";
import { at, collect, fakeGws, PASSWORD } from "./helpers";

const NOON = at("2026-12-23T12:00:00Z");
const ICLOUD = { icloud: "sam.made-up" };
const definition = (n: number, label: string) => ({ key: `unread.account_${n}`, type: "series" as const, unit: "count", label, intervalSec: 300 });
const DEFINITIONS = [definition(1, "Google 1"), definition(2, "iCloud 1")];
const point = (n: number, value: number) => ({ key: `unread.account_${n}`, ts: NOON, value });

/** A mail server on this machine. `answer` gives the lines for a command, without its tag; undefined says nothing. */
async function mail(answer: (command: string) => string | undefined, greeting = "* OK [CAPABILITY IMAP4rev1] made-up server ready\r\n") {
  const lines: string[] = [];
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    open.add(socket.on("error", () => {}));
    socket.write(greeting);
    let text = "";
    socket.on("data", (data) => {
      text += data;
      for (let end; (end = text.indexOf("\r\n")) >= 0; text = text.slice(end + 2)) {
        const [tag, ...rest] = text.slice(0, end).split(" ");
        lines.push(rest.join(" "));
        const said = answer(rest.join(" "));
        // In pieces, as a network may bring them
        if (said !== undefined) for (const part of said.replaceAll("TAG", tag).match(/[\s\S]{1,7}/g)!) socket.write(part);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    for (const socket of open) socket.destroy();
    server.close();
  });
  const { port } = server.address() as { port: number };
  return { lines, connect: () => connect(port, "127.0.0.1") };
}
const normal = (unseen: number) => (command: string) =>
  command.startsWith("LOGIN") ? "* CAPABILITY IMAP4rev1\r\nTAG OK LOGIN completed\r\n" : command.startsWith("STATUS") ? `* 3 EXISTS\r\n* STATUS "INBOX" (UNSEEN ${unseen})\r\nTAG OK STATUS completed\r\n` : "* BYE\r\nTAG OK\r\n";

test("the numbers sent are those of the two made-up accounts, never added up, and without an address", async () => {
  const gws = fakeGws({ gmail: { messagesUnread: 14 } });
  const { connect, lines } = await mail(normal(3));
  const sent = await collect(unread({ connect }), { gws: gws.path, ...ICLOUD }, { now: NOON });
  expect(sent).toEqual({ definitions: DEFINITIONS, points: [point(1, 14), point(2, 3)], problem: undefined });
  expect(JSON.stringify(sent)).not.toMatch(/sam|pass-word/);
  // The number of the inbox and nothing else
  expect(gws.calls()).toEqual([{ command: "gmail users labels get", params: { userId: "me", id: "INBOX", fields: "messagesUnread" } }]);
  await Bun.sleep(20);
  expect(lines).toEqual([`LOGIN "sam.made-up" "${PASSWORD}"`, "STATUS INBOX (UNSEEN)", "LOGOUT"]);
});

test("one account keeps its number, and an empty inbox is a zero", async () => {
  const { connect } = await mail(normal(0));
  expect((await collect(unread({ connect }), ICLOUD, { now: NOON })).points).toEqual([point(2, 0)]);
  expect((await collect(unread(), { gws: fakeGws({ gmail: { messagesUnread: 0 } }).path }, { now: NOON })).points).toEqual([point(1, 0)]);
});

test("an account that cannot be read does not hold up the other one", async () => {
  const { connect } = await mail(normal(3));
  const sent = await collect(unread({ connect }), { gws: fakeGws({ code: 2, gmail: { error: { code: 401 } } }).path, ...ICLOUD }, { now: NOON });
  expect(sent.points).toEqual([point(2, 3)]);
  expect(sent.problem).toMatchObject({ state: "permission_needed" });
  expect((await collect(unread(), { gws: fakeGws({ gmail: { id: "INBOX" } }).path }, { now: NOON })).problem!.state).toBe("error");
});

test.each([
  ["a refused password", "TAG NO [AUTHENTICATIONFAILED] made-up reason\r\n", "permission_needed", "vindu secret set ICLOUD_PASSWORD"],
  ["a server that is busy", "TAG NO [UNAVAILABLE] made-up reason\r\n", "error", "in 5 minutes"],
  ["a command it does not know", "TAG BAD made-up reason\r\n", "error", "in 5 minutes"],
])("iCloud: %s", async (_, said, state, text) => {
  const { connect, lines } = await mail(() => said);
  const { points, problem } = await collect(unread({ connect }), ICLOUD, { now: NOON });
  expect(points).toEqual([]);
  expect(problem!.state).toBe(state as any);
  expect(problem!.message).toContain(text);
  expect(problem!.message).not.toMatch(/made-up|sam|pass-word/);
  expect(lines).toHaveLength(1);
});

test("iCloud: no server, another greeting, no number, and no password", async () => {
  const problemOf = async (part: { connect: () => Socket }, secrets?: Record<string, string>) => (await collect(unread(part), ICLOUD, { now: NOON, ...(secrets && { secrets }) })).problem!.state;
  expect(await problemOf({ connect: () => connect(1, "127.0.0.1") })).toBe("error");
  const bye = await mail(normal(3), "* BYE go away\r\n");
  bye.connect().destroy();
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  expect((await collect(unread(bye), ICLOUD, { now: NOON, signal: controller.signal })).problem!.state).toBe("error");
  expect(bye.lines).toEqual([]);
  expect(await problemOf(await mail((command) => (command.startsWith("LOGIN") ? "TAG OK\r\n" : "TAG OK STATUS completed\r\n")))).toBe("error");
  const never = await mail(normal(3));
  expect(await problemOf(never, {})).toBe("permission_needed");
  expect(never.lines).toEqual([]);
});

test("a password cannot carry a second command", async () => {
  const { connect, lines } = await mail(normal(3));
  await collect(unread({ connect }), ICLOUD, { now: NOON, secrets: { ICLOUD_PASSWORD: 'a"b\\c' } });
  expect(lines[0]).toBe('LOGIN "sam.made-up" "a\\"b\\\\c"');
  const other = await mail(normal(3));
  expect((await collect(unread(other), ICLOUD, { now: NOON, secrets: { ICLOUD_PASSWORD: "a\r\nb DELETE INBOX" } })).problem!.state).toBe("permission_needed");
  expect(other.lines).toEqual([]);
});

test("a server that says nothing is left when the source is stopped", async () => {
  const { connect, lines } = await mail(() => undefined);
  const controller = new AbortController();
  const run = collect(unread({ connect }), ICLOUD, { now: NOON, signal: controller.signal });
  while (!lines.length) await Bun.sleep(5);
  controller.abort();
  expect((await run).problem!.state).toBe("error");
});
