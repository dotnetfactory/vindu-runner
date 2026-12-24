// How many events the calendars have today, and their titles after "vindu content on calendar". Google through gws, iCloud
// with an app-specific password.
import type { Fetch } from "../client";
import type { Definition } from "../protocol";
import { askAll, chooseAccounts, describeAccounts, usageOf, usesICloud, type Accounts, type Which } from "./accounts";
import { askGoogle, unexpectedOf } from "./gws";
import { ICLOUD_SECRET, loginOf, readCalendars } from "./icloud";
import { runProgram, type RunProgram } from "./program";
import { shorten, type Source } from "./source";

const EVERY_SEC = 300;
/** So many titles are sent. The count knows no limit. */
const TITLES = 50;

/** From midnight to midnight on this machine, in Unix seconds: 23 or 25 hours when the clock changes. */
export type Day = { start: number; end: number };
/** `at` and `until` are Unix seconds. An all-day event lasts from midnight to midnight on this machine, wherever it was written. */
export type Event = { at: number; until: number; allDay: boolean; title: string };

const count: Definition = { key: "calendar.events_today", type: "series", unit: "count", label: "Events today", intervalSec: EVERY_SEC };
const titles: Definition = { key: "calendar.events", type: "latest", class: "content", label: "Titles of today's events", intervalSec: EVERY_SEC };

/** The same time of the day so many days later. */
export const addDays = (at: number, days: number) => {
  const date = new Date(at * 1000);
  return date.setDate(date.getDate() + days) / 1000;
};
const midnight = (year: number, month: number, day: number) => new Date(year, month, day).getTime() / 1000;

export function calendar({ run = runProgram, which = Bun.which as Which, fetch = globalThis.fetch as Fetch } = {}): Source {
  return {
    name: "calendar",
    everySec: EVERY_SEC,
    onByDefault: false,
    usage: usageOf("calendar"),
    hasContent: true,
    secrets: [ICLOUD_SECRET],
    needsSecrets: usesICloud,
    options: (args, before) => chooseAccounts("calendar", args, before, which),
    describe: describeAccounts,

    async collect({ now, options, content, secrets, memory, signal }) {
      const { gws, icloud } = options as Accounts;
      const date = new Date(now * 1000);
      const start = midnight(date.getFullYear(), date.getMonth(), date.getDate());
      const day = { start, end: midnight(date.getFullYear(), date.getMonth(), date.getDate() + 1) };
      const { found, problem } = await askAll([
        gws ? readGoogle(run, gws, day, content, signal) : undefined,
        icloud ? (async () => readCalendars(fetch, loginOf(icloud, secrets), day, signal))() : undefined,
      ]);
      const events = found
        .flatMap((some) => some ?? [])
        .filter(({ at, until }) => at < day.end && (until > day.start || at >= day.start))
        .sort((a, b) => a.at - b.at || a.until - b.until);
      const docOf = (items: Event[]) => ({ items: items.slice(0, TITLES).map(({ at, until, allDay, title }) => ({ at, until, all_day: allDay, title: shorten(title) })) });
      // The board keeps a document until a newer one comes. So after "content off" each run sends an empty one.
      const hadTitles = content || memory?.titles;
      const isComplete = !problem; // without one of the accounts the count would be too low
      return {
        definitions: [count, ...(hadTitles ? [titles] : [])],
        points: isComplete ? [{ key: count.key, ts: now, value: events.length }] : [],
        snapshots: hadTitles && (isComplete || !content) ? [{ key: titles.key, ts: now, doc: docOf(content ? events : []) }] : [],
        memory: hadTitles ? { titles: true } : undefined,
        problem,
      };
    },
  };
}

/** The main calendar of the account. The titles are asked for only when they may be sent. */
async function readGoogle(run: RunProgram, gws: string, day: Day, content: boolean, signal: AbortSignal): Promise<Event[]> {
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const { items = [] } = await askGoogle(run, gws, ["calendar", "events", "list"], {
    calendarId: "primary", timeMin: iso(day.start), timeMax: iso(day.end), singleEvents: true, maxResults: 2500,
    fields: `items(status,eventType,start,end${content ? ",summary" : ""})`,
  }, signal);
  const timeOf = ({ date, dateTime }: { date?: string; dateTime?: string } = {}) => {
    const [year, month, of] = date?.split("-").map(Number) ?? [];
    const time = date ? midnight(year, month - 1, of) : Date.parse(dateTime!) / 1000;
    if (Number.isNaN(time)) throw unexpectedOf("Google");
    return time;
  };
  // Where somebody works is no event.
  return items
    .filter(({ status, eventType }: any) => status !== "cancelled" && eventType !== "workingLocation")
    .map(({ start, end, summary = "" }: any) => ({ at: timeOf(start), until: timeOf(end), allDay: !!start?.date, title: String(summary) }));
}
