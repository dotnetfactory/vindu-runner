// iCloud with an app-specific password: the events of a day over CalDAV (RFC 4791), and the number of unread messages over
// IMAP (RFC 3501). Both only read.
import { connect as connectTls } from "node:tls";
import type { Socket } from "node:net";
import type { Fetch } from "../client";
import { addDays, type Day, type Event } from "./calendar";
import { unexpectedOf } from "./gws";
import { SourceProblem } from "./source";

export const ICLOUD_SECRET = "ICLOUD_PASSWORD";
const CALENDARS = "https://caldav.icloud.com/";
const MAIL = "imap.mail.me.com";
const CALL_SEC = 30;

export type Login = { user: string; password: string };

const refused = (what: string) =>
  new SourceProblem("permission_needed", `Apple refused the ${what} or its app-specific password. Make a new password at https://account.apple.com and type: vindu secret set ${ICLOUD_SECRET}`);

/** The stored password, or the sentence that asks for it. */
export function loginOf(user: string, secrets: Record<string, string>): Login {
  const password = secrets[ICLOUD_SECRET];
  if (!password) throw new SourceProblem("permission_needed", `There is no password for iCloud on this machine. Type: vindu secret set ${ICLOUD_SECRET}`);
  return { user, password };
}

// --- Calendars ---

const DAV = `xmlns="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"`;

/** The events of this day in every calendar of the account. */
export async function readCalendars(fetch: Fetch, { user, password }: Login, day: Day, signal: AbortSignal): Promise<Event[]> {
  async function ask(method: string, url: URL, body: string, depth = "0"): Promise<string[]> {
    // The answer names the next address, and the password goes there.
    if (url.protocol !== "https:" || !/(^|\.)icloud\.com$/.test(url.hostname)) throw unexpectedOf("iCloud");
    let response, text;
    try {
      response = await fetch(url.href, {
        method,
        headers: { authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`, "content-type": "application/xml; charset=utf-8", depth },
        body: `<?xml version="1.0" encoding="utf-8"?>${body}`,
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(CALL_SEC * 1000)]),
      });
      // Anyone who sends an invitation writes this text. As entities, its tags cannot end an element of the answer
      text = (await response.text()).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, data) => data.replace(/[&<>]/g, (c: string) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]));
    } catch {
      throw unexpectedOf("iCloud");
    }
    if (response.status === 401) throw refused("Apple Account");
    if (response.status !== 207) throw unexpectedOf("iCloud");
    return inside(text, "response");
  }
  /** Asks for an address and gives it in full. */
  async function find(url: URL, name: string): Promise<URL> {
    const [found] = (await ask("PROPFIND", url, `<propfind ${DAV}><prop><${name}/></prop></propfind>`)).flatMap((one) => inside(one, name.replace("c:", ""))).flatMap((one) => inside(one, "href"));
    if (!found || !URL.canParse(plain(found), url.href)) throw unexpectedOf("iCloud");
    return new URL(plain(found), url);
  }

  const home = await find(await find(new URL(CALENDARS), "current-user-principal"), "c:calendar-home-set");
  const all = await ask("PROPFIND", home, `<propfind ${DAV}><prop><resourcetype/><c:supported-calendar-component-set/></prop></propfind>`, "1");
  // Not the lists of reminders, the inbox and what others publish.
  const calendars = all.filter((one) => /<(\w+:)?calendar[\s/>]/.test(inside(one, "resourcetype")[0] ?? "") && /name=["']VEVENT["']/.test(one));
  const range = `start="${stamp(day.start)}" end="${stamp(day.end)}"`;
  const query = `<c:calendar-query ${DAV}><prop><c:calendar-data><c:expand ${range}/></c:calendar-data></prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range ${range}/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
  const events = await Promise.all(
    calendars.map(async (one) => {
      const url = new URL(plain(inside(one, "href")[0] ?? ""), home);
      return (await ask("REPORT", url, query, "1")).flatMap((found) => inside(found, "calendar-data")).flatMap((data) => readEvents(plain(data)));
    }),
  );
  return events.flat();
}

/** The insides of all elements of this name, whatever their prefix. */
const inside = (xml: string, name: string) => [...xml.matchAll(new RegExp(`<((?:\\w+:)?${name})(?:\\s[^>]*[^>/])?>([\\s\\S]*?)</\\1>`, "g"))].map(([, , content]) => content);

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const plain = (xml: string) =>
  xml
    .trim()
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w+));/gi, (all, decimal, hex, name) => (name ? (ENTITIES[name] ?? all) : String.fromCodePoint(Math.min(decimal ? Number(decimal) : parseInt(hex, 16), 0x10ffff))));

const stamp = (seconds: number) => new Date(seconds * 1000).toISOString().replace(/[-:]|\.\d+/g, "");

/** The events of an iCalendar text (RFC 5545), in which each repetition is an event of its own. */
export function readEvents(text: string): Event[] {
  // "^" also begins after these three, which end no line here. They can stand in the text of an event
  const unfolded = text.replace(/\r?\n[ \t]/g, "").replace(/\r(?!\n)|[\u2028\u2029]/g, " ").replace(/^BEGIN:VALARM[\s\S]*?^END:VALARM/gm, "");
  return [...unfolded.matchAll(/^BEGIN:VEVENT\r?\n([\s\S]*?)^END:VEVENT/gm)].flatMap(([, event]): Event[] => {
    const field = (name: string) => event.match(new RegExp(`^${name}((?:;[^:;\\r\\n"]*(?:"[^"\\r\\n]*"[^:;\\r\\n"]*)*)*):(.*?)\\r?$`, "m"));
    const start = field("DTSTART");
    // iCloud was asked for every repetition by itself. With a rule still in it, nobody knows whether one is today.
    if (!start || field("RRULE")) throw unexpectedOf("iCloud");
    if (field("STATUS")?.[2] === "CANCELLED") return [];
    const allDay = /^\d{8}$/.test(start[2]);
    const at = timeOf(start);
    const end = field("DTEND");
    const [, weeks = 0, days = 0, hours = 0, minutes = 0, seconds = 0] = field("DURATION")?.[2].match(/^\+?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/) ?? [];
    const lasts = Number(weeks) * 7 + Number(days) || (allDay ? 1 : 0);
    const until = end ? timeOf(end) : addDays(at, lasts) + Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
    return [{ at, until, allDay, title: (field("SUMMARY")?.[2] ?? "").replace(/\\([\\;,nN])/g, (_, c) => (c.toLowerCase() === "n" ? " " : c)) }];
  });
}

/** 20261223, 20261223T140000Z, or 20261223T090000 with or without a time zone. */
function timeOf([, options, value]: RegExpMatchArray): number {
  const [, date, clock = "000000", z] = value.match(/^(\d{8})(?:T(\d{6})(Z?))?$/) ?? [];
  if (!date) throw unexpectedOf("iCloud");
  const [year, month, day] = [date.slice(0, 4), date.slice(4, 6), date.slice(6)].map(Number);
  const [hour, minute, second] = clock.match(/../g)!.map(Number);
  const timeZone = z ? "UTC" : options.match(/;TZID="?([^";]+)/)?.[1];
  if (timeZone)
    try {
      return (globalThis as any).Temporal.ZonedDateTime.from({ year, month, day, hour, minute, second, timeZone }).epochMilliseconds / 1000;
    } catch {} // shortcut: a zone with a name of its own counts as this machine's, matters only when iCloud ignores "expand"
  return new Date(year, month - 1, day, hour, minute, second).getTime() / 1000;
}

// --- Mail ---

/** Asks for the count only: STATUS opens no mailbox. */
export async function countUnread(connect: () => Socket, { user, password }: Login, signal: AbortSignal): Promise<number> {
  const quoted = (text: string) => `"${text.replace(/["\\]/g, "\\$&")}"`;
  if (/[^ -~]/.test(user + password)) throw refused("iCloud Mail account");
  const socket = connect();
  socket.on("error", () => {}); // seen below; one that comes later must not end the runner
  const limit = AbortSignal.any([signal, AbortSignal.timeout(CALL_SEC * 1000)]);
  const stop = () => void socket.destroy(new Error("stopped"));
  if (limit.aborted) stop();
  limit.addEventListener("abort", stop);
  try {
    const chunks = socket[Symbol.asyncIterator]();
    /** Everything up to the line that ends an answer. */
    async function answer(end: RegExp): Promise<string> {
      for (let text = ""; text.length < 65_536; ) {
        const { done, value } = await chunks.next();
        if (done) break;
        text += value.toString("latin1");
        if (end.test(text)) return text;
      }
      throw unexpectedOf("iCloud Mail");
    }
    await answer(/^\* OK\b.*\r\n/);
    socket.write(`a LOGIN ${quoted(user)} ${quoted(password)}\r\n`);
    const login = await answer(/^a \w+.*\r\n/m);
    if (/^a NO\b(?! \[UNAVAILABLE\])/im.test(login)) throw refused("iCloud Mail account");
    if (!/^a OK\b/im.test(login)) throw unexpectedOf("iCloud Mail");
    socket.write("b STATUS INBOX (UNSEEN)\r\n");
    const [, count] = (await answer(/^b \w+.*\r\n/m)).match(/^\* STATUS "?INBOX"? \([^)]*\bUNSEEN (\d+)/im) ?? [];
    if (!count) throw unexpectedOf("iCloud Mail");
    socket.write("c LOGOUT\r\n");
    return Number(count);
  } catch (error) {
    throw error instanceof SourceProblem ? error : unexpectedOf("iCloud Mail");
  } finally {
    limit.removeEventListener("abort", stop);
    socket.destroy();
  }
}

export const connectToMail = (): Socket => connectTls({ host: MAIL, port: 993, servername: MAIL });
