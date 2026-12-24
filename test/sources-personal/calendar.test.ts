import { describe, expect, onTestFinished, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { calendar } from "../../src/sources/calendar";
import { SIGN_IN } from "../../src/sources/gws";
import { newHome } from "../core/helpers";
import { at, collect, fakeGws, fakeICloud, ics, inZone, PASSWORD } from "./helpers";

const NOON = at("2026-12-23T12:00:00-05:00");
const ICLOUD = { icloud: "sam@example.com" };
const timed = (start: string, end: string, more = {}) => ({ status: "confirmed", eventType: "default", start: { dateTime: start }, end: { dateTime: end }, ...more });
const days = (start: string, end: string, more = {}) => ({ status: "confirmed", eventType: "default", start: { date: start }, end: { date: end }, ...more });
const count = (sent: Awaited<ReturnType<typeof collect>>) => sent.points!.map(({ value }) => value);

/** 6 of these touch Dec 23 in New York. */
const EVENTS = [
  timed("2026-12-23T09:30:00-05:00", "2026-12-23T10:00:00-05:00", { summary: "Dentist" }),
  timed("2026-12-24T04:00:00Z", "2026-12-24T04:30:00Z", { summary: "Late call", recurringEventId: "weekly" }), // 11 PM in New York
  timed("2026-12-22T22:00:00-05:00", "2026-12-23T01:00:00-05:00", { summary: "Night train" }),
  timed("2026-12-23T15:00:00-05:00", "2026-12-23T15:00:00-05:00", { summary: "Reminder without a length" }),
  days("2026-12-23", "2026-12-24", { summary: "Birthday of Robin" }),
  days("2026-12-20", "2026-12-27", { summary: "Holidays" }),
  timed("2026-12-22T23:00:00-05:00", "2026-12-23T00:00:00-05:00", { summary: "Over at midnight" }),
  timed("2026-12-24T00:00:00-05:00", "2026-12-24T01:00:00-05:00", { summary: "Tomorrow" }),
  days("2026-12-24", "2026-12-25", { summary: "All day tomorrow" }),
  days("2026-12-22", "2026-12-23", { summary: "All day yesterday" }),
  timed("2026-12-23T16:00:00-05:00", "2026-12-23T17:00:00-05:00", { summary: "Called off", status: "cancelled" }),
  days("2026-12-23", "2026-12-24", { summary: "Home", eventType: "workingLocation" }),
];

describe("Google", () => {
  test("sends how many of the made-up events are today, and no title", async () => {
    inZone("America/New_York");
    const gws = fakeGws({ calendar: { items: EVENTS } });
    const sent = await collect(calendar(), { gws: gws.path }, { now: NOON });
    expect(sent.definitions).toEqual([{ key: "calendar.events_today", type: "series", unit: "count", label: "Events today", intervalSec: 300 }]);
    expect(sent.points).toEqual([{ key: "calendar.events_today", ts: NOON, value: 6 }]);
    expect(sent.snapshots).toEqual([]);
    expect(JSON.stringify(sent)).not.toMatch(/Dentist|Robin|Holidays/);
    // The title was not even asked for
    expect(gws.calls()).toEqual([{
      command: "calendar events list",
      params: { calendarId: "primary", timeMin: "2026-12-23T05:00:00.000Z", timeMax: "2026-12-24T05:00:00.000Z", singleEvents: true, maxResults: 2500, fields: "items(status,eventType,start,end)" },
    }]);
    expect(gws.where()).toEqual(["/"]); // a file .env of another folder could change where gws signs in
  });

  test("a day without events is a zero", async () => {
    expect(count(await collect(calendar(), { gws: fakeGws({ calendar: {} }).path }, { now: NOON }))).toEqual([0]);
  });

  test.each([
    ["no sign-in", { code: 2, calendar: { error: { code: 401, reason: "authError", message: "Access denied. No credentials provided." } } }, "permission_needed", SIGN_IN],
    ["a permission is missing", { code: 1, calendar: { error: { code: 403, reason: "insufficientPermissions", message: "Request had insufficient authentication scopes." } } }, "permission_needed", SIGN_IN],
    ["the API is off", { code: 1, calendar: { error: { code: 403, reason: "accessNotConfigured", message: "made up" } } }, "permission_needed", "https://console.cloud.google.com/apis/library/calendar-json.googleapis.com"],
    ["too many calls", { code: 1, calendar: { error: { code: 403, reason: "rateLimitExceeded", message: "made up" } } }, "error", "in 5 minutes"],
    ["no network", { code: 2, calendar: { error: { code: 401, reason: "authError", message: "Authentication failed: Failed to get token: error sending request: dns error" } } }, "error", "in 5 minutes"],
    ["an answer that is no calendar", { calendar: { items: [{ start: {}, end: {} }] } }, "error", "in 5 minutes"],
  ])("%s: no number, and what to do", async (_, answer, state, text) => {
    const sent = await collect(calendar(), { gws: fakeGws(answer).path }, { now: NOON });
    expect(sent.points).toEqual([]);
    expect(sent.problem!.state).toBe(state as any);
    expect(sent.problem!.message).toContain(text);
    expect(sent.problem!.message).not.toContain("made up");
  });

  test("gws was moved", async () => {
    const sent = await collect(calendar(), { gws: "/nowhere/gws" }, { now: NOON });
    expect(sent.problem).toMatchObject({ state: "unavailable" });
  });

  test("a gws that is a script finds what is next to it, as in the short search path of the service; without that it says what to install", async () => {
    const before = process.env.PATH;
    process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
    onTestFinished(() => void (process.env.PATH = before));
    const folder = newHome();
    const gws = join(folder, "gws");
    const program = (path: string, text: string) => (writeFileSync(path, text), chmodSync(path, 0o755));
    program(gws, "#!/usr/bin/env made-up-node\n");
    const alone = await collect(calendar(), { gws }, { now: NOON });
    expect(alone.points).toEqual([]);
    expect(alone.problem!.state).toBe("unavailable");
    expect(alone.problem!.message).toContain("https://github.com/googleworkspace/cli/releases");

    program(join(folder, "made-up-node"), "#!/bin/sh\necho '{\"items\":[]}'\n");
    expect(count(await collect(calendar(), { gws }, { now: NOON }))).toEqual([0]);
  });
});

describe("iCloud", () => {
  // Each repetition comes by itself, in UTC, as iCloud does it for "expand". 7 of these touch Dec 23 in New York.
  const HOMELIFE = [
    ics("DTSTART:20261223T143000Z", "DTEND:20261223T150000Z", "SUMMARY:Dentist\\, then bus\r\n  number 4", "BEGIN:VALARM", "DURATION:PT99H", "TRIGGER:-PT15M", "END:VALARM"),
    ics("DTSTART:20261224T040000Z", "DURATION:PT30M", "RECURRENCE-ID:20261224T040000Z", "SUMMARY:Late call"),
    ics("DTSTART;VALUE=DATE:20261223", "SUMMARY:Bins & <paper>"),
    ics("DTSTART;VALUE=DATE:20261220", "DTEND;VALUE=DATE:20261227", "SUMMARY:Holidays"),
    ics("DTSTART:20261223T200000Z", "DTEND:20261223T210000Z", "STATUS:CANCELLED", "SUMMARY:Called off"),
    ics("DTSTART;VALUE=DATE:20261224", "DTEND;VALUE=DATE:20261225", "SUMMARY:Tomorrow"),
  ];
  const WORK = [
    ics("DTSTART;TZID=Europe/Berlin:20261224T050000", "DTEND;TZID=Europe/Berlin:20261224T053000", "SUMMARY:In Berlin it is tomorrow"),
    ics("DTSTART:20261223T170000", "DTEND:20261223T180000", "SUMMARY:At five wherever I am"),
    ics('DTSTART;X-NOTE="a:b";TZID="Made up; time":20261223T230000', "DURATION:P1D", "SUMMARY:A zone of its own"),
  ];

  test("sends how many of the made-up events are today, from every calendar, and no title", async () => {
    inZone("America/New_York");
    const { fetch, calls } = fakeICloud({ home: HOMELIFE, work: WORK });
    const sent = await collect(calendar({ fetch }), ICLOUD, { now: NOON });
    expect(sent.problem).toBeUndefined();
    expect(sent.points).toEqual([{ key: "calendar.events_today", ts: NOON, value: 7 }]);
    expect(sent.snapshots).toEqual([]);
    expect(JSON.stringify(sent)).not.toMatch(/Dentist|Holidays|example\.com|pass-word/);
    expect(calls.map(({ method, url, depth }) => `${method} ${url} ${depth}`).sort()).toEqual([
      "PROPFIND https://caldav.icloud.com/ 0",
      "PROPFIND https://caldav.icloud.com/1234567/principal/ 0",
      "PROPFIND https://p42-caldav.icloud.com/1234567/calendars/ 1",
      "REPORT https://p42-caldav.icloud.com/1234567/calendars/home/ 1",
      "REPORT https://p42-caldav.icloud.com/1234567/calendars/work/ 1",
    ]);
    for (const { authorization } of calls) expect(authorization).toBe(`Basic ${btoa(`sam@example.com:${PASSWORD}`)}`);
    for (const { body } of calls.filter(({ method }) => method === "REPORT")) for (const element of ["expand", "time-range"]) expect(body).toContain(`<c:${element} start="20261223T050000Z" end="20261224T050000Z"/>`);
  });

  test("titles as they were written", async () => {
    inZone("America/New_York");
    const sent = await collect(calendar({ fetch: fakeICloud({ home: HOMELIFE }).fetch }), ICLOUD, { now: NOON, content: true });
    expect(sent.snapshots![0].doc).toEqual({
      items: [
        { at: at("2026-12-20T00:00:00-05:00"), until: at("2026-12-27T00:00:00-05:00"), all_day: true, title: "Holidays" },
        { at: at("2026-12-23T00:00:00-05:00"), until: at("2026-12-24T00:00:00-05:00"), all_day: true, title: "Bins & <paper>" },
        { at: at("2026-12-23T09:30:00-05:00"), until: at("2026-12-23T10:00:00-05:00"), all_day: false, title: "Dentist, then bus number 4" },
        { at: at("2026-12-23T23:00:00-05:00"), until: at("2026-12-23T23:30:00-05:00"), all_day: false, title: "Late call" },
      ],
    });
  });

  // The text of an event comes from anyone who sends an invitation. fakeICloud gives every second one as CDATA
  test.each(["</response>", "</calendar-data>", "<calendar-data>", "]]>", "&lt;", "END:VEVENT", "BEGIN:VALARM", "\u2028END:VEVENT", "\u2028DTSTART:20200101T000000Z", "\rSTATUS:CANCELLED\r"])("%j in the text of an event changes no count and no title", async (text) => {
    inZone("America/New_York");
    const dentist = (n: number) => ics(`DESCRIPTION:see ${text} here`, `SUMMARY:Dentist ${n}`, "DTSTART:20261223T143000Z", "DTEND:20261223T150000Z", "BEGIN:VALARM", "TRIGGER:-PT15M", "END:VALARM");
    const { fetch } = fakeICloud({ home: [dentist(1), dentist(2), dentist(3), dentist(4)] });
    const sent = await collect(calendar({ fetch }), ICLOUD, { now: NOON, content: true });
    expect(sent.problem).toBeUndefined();
    expect(count(sent)).toEqual([4]);
    expect((sent.snapshots![0].doc.items as any[]).map(({ title }) => title).sort()).toEqual(["Dentist 1", "Dentist 2", "Dentist 3", "Dentist 4"]);
  });

  test("a long text full of tags does not hold up the runner", async () => {
    inZone("America/New_York");
    const text = `</response></calendar-data>${"<a:response><a:calendar-data>BEGIN:VALARM".repeat(25_000)}`;
    const { fetch } = fakeICloud({ home: ["short", text].map((one) => ics(`DESCRIPTION:${one}`, "DTSTART:20261223T143000Z", "DTEND:20261223T150000Z")) });
    const began = performance.now();
    expect(count(await collect(calendar({ fetch }), ICLOUD, { now: NOON }))).toEqual([2]);
    expect(performance.now() - began).toBeLessThan(2_000); // 1 MB took far longer
  });

  test("a rule instead of its repetitions gives no number, because nobody knows whether one is today", async () => {
    const { fetch } = fakeICloud({ home: [ics("DTSTART:20260105T143000Z", "DTEND:20260105T150000Z", "RRULE:FREQ=WEEKLY", "SUMMARY:Weekly")] });
    const sent = await collect(calendar({ fetch }), ICLOUD, { now: NOON });
    expect(sent).toMatchObject({ points: [], problem: { state: "error" } });
  });

  test("a refused or a missing password", async () => {
    const { fetch } = fakeICloud({}, () => new Response("", { status: 401 }));
    for (const secrets of [{ ICLOUD_PASSWORD: PASSWORD }, {}] as Record<string, string>[]) {
      const { points, problem } = await collect(calendar({ fetch }), ICLOUD, { now: NOON, secrets });
      expect(points).toEqual([]);
      expect(problem).toMatchObject({ state: "permission_needed" });
      expect(problem!.message).toContain("vindu secret set ICLOUD_PASSWORD");
      expect(problem!.message).not.toMatch(/pass-word|example\.com/);
    }
  });

  test("the password goes to iCloud only, whatever address an answer names", async () => {
    for (const elsewhere of ["https://icloud.com.evil.example/1/", "http://p42-caldav.icloud.com/1/", "https://evilicloud.com/1/"]) {
      const { fetch, calls } = fakeICloud({}, ({ url }) => (url.endsWith("/principal/") ? new Response(`<multistatus xmlns="DAV:"><response><propstat><prop><calendar-home-set><href>${elsewhere}</href></calendar-home-set></prop></propstat></response></multistatus>`, { status: 207 }) : undefined));
      expect((await collect(calendar({ fetch }), ICLOUD, { now: NOON })).problem!.state).toBe("error");
      expect(calls.map(({ url }) => new URL(url).host)).toEqual(["caldav.icloud.com", "caldav.icloud.com"]);
    }
    const { fetch, calls } = fakeICloud({}, () => new Response(null, { status: 301, headers: { location: "https://evil.example/" } }));
    expect((await collect(calendar({ fetch }), ICLOUD, { now: NOON })).problem!.state).toBe("error");
    expect(calls).toHaveLength(1);
  });
});

describe("the day is that of this machine", () => {
  test.each([
    ["the short day", "2026-03-08", "2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z", "2026-03-08T23:30:00-04:00", "2026-03-09T00:30:00-04:00", "20260308", "20260309"],
    ["the long day", "2026-11-01", "2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z", "2026-11-01T23:30:00-05:00", "2026-11-02T00:30:00-05:00", "20261101", "20261102"],
  ])("%s in New York", async (_, date, timeMin, timeMax, late, tomorrow, day, next) => {
    inZone("America/New_York");
    const until = (text: string) => new Date(Date.parse(text) + 60_000).toISOString();
    const nextDate = `${next.slice(0, 4)}-${next.slice(4, 6)}-${next.slice(6)}`;
    const gws = fakeGws({ calendar: { items: [timed(late, until(late)), timed(tomorrow, until(tomorrow)), days(date, nextDate), days(nextDate, nextDate.replace(/..$/, "10"))] } });
    const utc = (text: string) => new Date(text).toISOString().replace(/[-:]|\.\d+/g, "");
    const { fetch, calls } = fakeICloud({ home: [ics(`DTSTART:${utc(late)}`, "DURATION:PT1M"), ics(`DTSTART:${utc(tomorrow)}`, "DURATION:PT1M"), ics(`DTSTART;VALUE=DATE:${day}`, "DURATION:P1D"), ics(`DTSTART;VALUE=DATE:${next}`, "DURATION:P1D")] });
    for (const now of [at(timeMin), at(late), at(timeMax) - 60]) {
      expect(count(await collect(calendar(), { gws: gws.path }, { now }))).toEqual([2]);
      expect(count(await collect(calendar({ fetch }), ICLOUD, { now }))).toEqual([2]);
    }
    for (const { params } of gws.calls()) expect(params).toMatchObject({ timeMin, timeMax });
    for (const { body } of calls.filter(({ method }) => method === "REPORT")) expect(body).toContain(`<c:expand start="${utc(timeMin)}" end="${utc(timeMax)}"/>`);
  });

  test("the same event is tomorrow in one zone and today in another", async () => {
    const gws = fakeGws({ calendar: { items: [timed("2026-12-23T16:00:00Z", "2026-12-23T16:30:00Z")] } });
    inZone("Asia/Tokyo"); // 1 AM on Dec 24
    expect(count(await collect(calendar(), { gws: gws.path }, { now: at("2026-12-23T12:00:00Z") }))).toEqual([0]);
    inZone("Europe/London");
    expect(count(await collect(calendar(), { gws: gws.path }, { now: at("2026-12-23T12:00:00Z") }))).toEqual([1]);
  });

  test("an all-day event without an end is over at midnight, also after the day of 23 hours", async () => {
    inZone("America/New_York");
    const { fetch } = fakeICloud({ home: [ics("DTSTART;VALUE=DATE:20270314")] });
    for (const [now, events] of [["2027-03-14T23:30:00-04:00", 1], ["2027-03-15T00:30:00-04:00", 0]] as const) expect(count(await collect(calendar({ fetch }), ICLOUD, { now: at(now) }))).toEqual([events]);
  });
});

describe("both accounts", () => {
  test("their events are added up, and with one that cannot be read there is no number", async () => {
    inZone("America/New_York");
    const gws = fakeGws({ calendar: { items: EVENTS } });
    const { fetch } = fakeICloud({ home: [ics("DTSTART:20261223T143000Z", "DTEND:20261223T150000Z")] });
    const both = { gws: gws.path, ...ICLOUD };
    expect(count(await collect(calendar({ fetch }), both, { now: NOON }))).toEqual([7]);
    gws.set({ code: 2, calendar: { error: { code: 401 } } });
    const sent = await collect(calendar({ fetch }), both, { now: NOON, content: true });
    expect(sent).toMatchObject({ points: [], snapshots: [], problem: { state: "permission_needed" } });
  });
});

describe("content", () => {
  test("titles only while it is on, and afterwards an empty list at every run, also when the account cannot be read", async () => {
    inZone("America/New_York");
    const gws = fakeGws({ calendar: { items: EVENTS } });
    const source = calendar();
    const options = { gws: gws.path };
    const off = await collect(source, options, { now: NOON });
    expect(off.memory).toBeUndefined();

    const on = await collect(source, options, { now: NOON, content: true });
    expect(gws.calls().at(-1)!.params.fields).toBe("items(status,eventType,start,end,summary)");
    expect(on.definitions![1]).toEqual({ key: "calendar.events", type: "latest", class: "content", label: "Titles of today's events", intervalSec: 300 });
    expect((on.snapshots![0].doc.items as any[]).map(({ title }) => title)).toEqual(["Holidays", "Night train", "Birthday of Robin", "Dentist", "Reminder without a length", "Late call"]);
    expect(on.points).toEqual(off.points);

    for (const code of [0, 2]) {
      gws.set({ code, calendar: code ? { error: { code: 401 } } : { items: EVENTS } });
      const after = await collect(source, options, { now: NOON, memory: on.memory });
      expect(after.snapshots).toEqual([{ key: "calendar.events", ts: NOON, doc: { items: [] } }]);
      expect(after.memory).toEqual(on.memory);
      expect(JSON.stringify(after)).not.toMatch(/Dentist|Robin/);
    }
  });

  test("a full day stays inside what a document may hold", async () => {
    inZone("America/New_York");
    const items = Array.from({ length: 300 }, () => timed("2026-12-23T09:30:00-05:00", "2026-12-23T10:00:00-05:00", { summary: "é".repeat(500) }));
    const sent = await collect(calendar(), { gws: fakeGws({ calendar: { items } }).path }, { now: NOON, content: true });
    expect(count(sent)).toEqual([300]);
    expect(sent.snapshots![0].doc.items).toHaveLength(50);
    expect(Buffer.byteLength(JSON.stringify(sent.snapshots![0].doc))).toBeLessThan(64 * 1024);
  });
});

describe("turning it on", () => {
  const { options } = calendar({ which: (name) => (name === "gws" ? "/opt/bin/gws" : null) });

  test("saves the full path of gws and the account, and nothing typed keeps both", () => {
    expect(options!(["--google"], undefined)).toEqual({ gws: "/opt/bin/gws" });
    expect(options!(["--google", "--icloud", "sam@example.com"], undefined)).toEqual({ gws: "/opt/bin/gws", icloud: "sam@example.com" });
    expect(options!([], { gws: "/old/gws", icloud: "sam@example.com" })).toEqual({ gws: "/opt/bin/gws", icloud: "sam@example.com" });
    expect(options!(["--icloud", "sam@example.com"], { gws: "/old/gws" })).toEqual({ icloud: "sam@example.com" });
  });

  test("says what is missing", () => {
    expect(() => options!([], undefined)).toThrow(SIGN_IN);
    expect(() => options!(["--icloud", "a:b"], undefined)).toThrow("Name the account of iCloud");
    expect(() => options!(["--icloud", ""], undefined)).toThrow("Name the account of iCloud");
    expect(() => options!(["--outlook"], undefined)).toThrow();
    expect(() => calendar({ which: () => null }).options!(["--google"], undefined)).toThrow("gws is not installed");
  });

  test("the sign-in asks for reading the own calendar and for the labels, and the document prints it with its reasons", () => {
    const scopes = SIGN_IN.split(" --scopes ")[1].split(",");
    expect(scopes).toEqual(["https://www.googleapis.com/auth/calendar.events.owned.readonly", "https://www.googleapis.com/auth/gmail.labels"]);
    const document = readFileSync(join(import.meta.dir, "../../docs/permissions.md"), "utf8");
    for (const scope of scopes) expect(document).toContain(`- **${scope}**: `);
    expect(document.split(`\`${SIGN_IN}\``)).toHaveLength(3); // under Calendar and under Unread counts
  });
});
