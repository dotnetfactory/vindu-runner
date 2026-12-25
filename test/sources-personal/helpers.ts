import { onTestFinished } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Fetch } from "../../src/client";
import type { Source } from "../../src/sources";
import { newHome } from "../core/helpers";

export const PASSWORD = "made-upp-pass-word";

const before = process.env.TZ;
/** The time zone of this machine, for one test. A test can change it more than once: bun runs the first onTestFinished first. */
export function inZone(zone: string) {
  process.env.TZ = zone;
  onTestFinished(() => void (process.env.TZ = before ?? "UTC"));
}
export const at = (text: string) => Date.parse(text) / 1000;

/** A program called gws on this machine that writes down how it was called and prints a made-up answer. */
export function fakeGws(answers: { calendar?: unknown; gmail?: unknown; code?: number }) {
  const folder = newHome();
  const path = join(folder, "gws");
  const set = ({ code = 0, ...answers }: Parameters<typeof fakeGws>[0]) => {
    for (const [name, answer] of Object.entries(answers)) writeFileSync(join(folder, name), JSON.stringify(answer));
    writeFileSync(join(folder, "code"), String(code));
  };
  set(answers);
  writeFileSync(path, `#!/bin/sh\npwd -P >> "${folder}/where"\nprintf '%s\\n' "$*" >> "${folder}/calls"\necho "Using keyring backend: keyring" >&2\ncat "${folder}/$1"\nexit "$(cat "${folder}/code")"\n`);
  chmodSync(path, 0o755);
  const lines = (name: string) => (existsSync(join(folder, name)) ? readFileSync(join(folder, name), "utf8").trim().split("\n") : []);
  return {
    path, set,
    where: () => lines("where"),
    calls: () => lines("calls").map((line) => { const [command, params] = line.split(" --params "); return { command, params: JSON.parse(params) }; }),
  };
}

export type Dav = { method: string; url: string; authorization: string | null; depth: string | null; body: string };
const HOME = "https://p42-caldav.icloud.com/1234567/calendars/";

/** iCloud on this machine, with the calendars of one made-up account: a name, and the iCalendar text that a REPORT gives. */
export function fakeICloud(calendars: Record<string, string[]>, answer: (call: Dav) => Response | undefined = () => undefined) {
  const calls: Dav[] = [];
  const many = (responses: string[]) => new Response(`<?xml version='1.0' encoding='UTF-8'?><multistatus xmlns='DAV:'>${responses.join("")}</multistatus>`, { status: 207 });
  const one = (href: string, prop: string) => `<response xmlns="DAV:"><href>${href}</href><propstat><prop>${prop}</prop><status>HTTP/1.1 200 OK</status></propstat></response>`;
  const collection = (name: string, type: string, set: string) => one(`/1234567/calendars/${name}/`, `<resourcetype xmlns="DAV:"><collection/>${type}</resourcetype><supported-calendar-component-set xmlns="urn:ietf:params:xml:ns:caldav"><comp name='${set}' xmlns='urn:ietf:params:xml:ns:caldav'/></supported-calendar-component-set>`);
  const isCalendar = `<calendar xmlns="urn:ietf:params:xml:ns:caldav"/>`;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const call = { method: request.method, url: request.headers.get("x-url")!, authorization: request.headers.get("authorization"), depth: request.headers.get("depth"), body: await request.text() };
      calls.push(call);
      const special = answer(call);
      if (special) return special;
      if (call.url === "https://caldav.icloud.com/") return many([one("/", `<current-user-principal xmlns="DAV:"><href xmlns="DAV:">/1234567/principal/</href></current-user-principal>`)]);
      if (call.url === "https://caldav.icloud.com/1234567/principal/") return many([one("/1234567/principal/", `<calendar-home-set xmlns="urn:ietf:params:xml:ns:caldav"><href xmlns="DAV:">${HOME.replace(".com/", ".com:443/")}</href></calendar-home-set>`)]);
      if (call.url === HOME)
        return many([
          one("/1234567/calendars/", `<resourcetype xmlns="DAV:"><collection/></resourcetype>`),
          collection("inbox", `<schedule-inbox xmlns="urn:ietf:params:xml:ns:caldav"/>`, "VEVENT"),
          collection("reminders", isCalendar, "VTODO"),
          collection("holidays", `<subscribed xmlns="http://calendarserver.org/ns/"/>`, "VEVENT"),
          ...Object.keys(calendars).map((name) => collection(name, isCalendar, "VEVENT")),
        ]);
      const name = call.url.slice(HOME.length, -1);
      if (call.method === "REPORT" && calendars[name]) return many(calendars[name].map((ics, i) => one(`/1234567/calendars/${name}/${i}.ics`, `<getetag>"${i}"</getetag><calendar-data xmlns="urn:ietf:params:xml:ns:caldav">${i % 2 ? `<![CDATA[${ics.replaceAll("]]>", "]]]]><![CDATA[>")}]]>` : ics.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll("\r", "&#13;")}</calendar-data>`)));
      return new Response("", { status: 404 });
    },
  });
  onTestFinished(() => server.stop(true));
  const fetch: Fetch = (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("x-url", url);
    return globalThis.fetch(server.url, { ...init, headers });
  };
  return { fetch, calls };
}

/** An iCalendar text with one event, made of these lines. */
export const ics = (...lines: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:made-up", ...lines, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");

/** One run of a source, as the service does it. */
export const collect = (source: Source, options: object, more: { now: number; content?: boolean; memory?: unknown; secrets?: Record<string, string>; signal?: AbortSignal }) =>
  source.collect({ slot: more.now, content: false, memory: undefined, secrets: { ICLOUD_PASSWORD: PASSWORD }, log: () => {}, signal: new AbortController().signal, ...more, options });
