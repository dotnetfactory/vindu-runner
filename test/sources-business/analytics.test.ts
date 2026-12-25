import { expect, setDefaultTimeout, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { analytics } from "../../src/sources/analytics";
import { DAY, doc, HOUR, MIN, NOON, points, runner } from "../sources-local/helpers";
import { expectListed, problem, provider, stranger, type Call } from "./helpers";

setDefaultTimeout(30_000);

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const FILE = { type: "service_account", client_email: "made-up@example.com", private_key: privateKey, token_uri: "https://example.com/token" };
const LOGIN = "https://oauth2.googleapis.com";
const DATA = "https://analyticsdata.googleapis.com";

/** Google with made-up visitors, in the property's own time: `hours` holds active users under "2026122306", `days` active users, sessions and page views under "20261223". */
function machine({ timeZone = "America/New_York", hours = {} as Record<string, number>, days = {} as Record<string, string[]>, metadata = {} } = {}) {
  const property = { timeZone, hours, days };
  let at = NOON;
  let special: (call: Call) => Response | undefined = () => undefined;
  const { fetch, calls, stop } = provider([LOGIN, DATA], (call) => {
    const answer = special(call);
    if (answer) return answer;
    if (call.url.origin === LOGIN) {
      const [head, claims, signature] = call.body.assertion.split(".");
      const good = createVerify("RSA-SHA256").update(`${head}.${claims}`).verify(publicKey, signature, "base64url");
      return good ? { access_token: "made-up-token", expires_in: 3600 } : Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    if (call.headers.get("authorization") !== "Bearer made-up-token") return Response.json({ error: {} }, { status: 401 });
    const meta = { metadata: { timeZone: property.timeZone, ...metadata } };
    const [{ startDate, endDate }] = call.body.dateRanges;
    if (call.body.dimensions[0].name === "date") {
      const rows = Object.entries(property.days).filter(([day]) => day >= startDate.replaceAll("-", "") && day <= endDate.replaceAll("-", "")).map(([day, values]) => ({ dimensionValues: [{ value: day }], metricValues: values.map((value) => ({ value })) }));
      return { ...meta, ...(rows.length && { rows, rowCount: rows.length }) };
    }
    const days = Number(/^(\d+)daysAgo$/.exec(startDate)![1]);
    const start = new Date((at - days * DAY) * 1000).toLocaleDateString("en-CA", { timeZone: property.timeZone }).replaceAll("-", "");
    const all = Object.entries(property.hours).filter(([hour]) => hour.slice(0, 8) >= start).map(([hour, users]) => ({ dimensionValues: [{ value: hour }], metricValues: [{ value: String(users) }] }));
    const from = Number(call.body.offset ?? 0);
    return { ...meta, ...(all.length && { rows: all.slice(from, from + 20), rowCount: all.length }) };
  });
  const run = runner(analytics({ fetch }), { property: "123456" });
  return { property, calls, stop, answer: (f: typeof special) => void (special = f), collect: (now = NOON, file: unknown = FILE) => run((at = now), { secrets: { ANALYTICS_KEY: typeof file === "string" ? file : JSON.stringify(file) } }) };
}

/** "2026122306": the name of the hour in New York. */
const inNewYork = (at: number) => new Date((at - 5 * HOUR) * 1000).toISOString().slice(0, 13).replace(/\D/g, "");
const users = (sent: { points?: { ts: number; value: number }[] }) => sent.points!.map((p) => [p.ts, p.value]);

test("an hour is sent when Google has had its six hours for it, and never the part that is there before", async () => {
  const { collect, property } = machine();
  const sent: number[][] = [];
  for (let i = 0; i < 8; i++) {
    const now = NOON + i * HOUR + MIN;
    // 100 visitors in every hour. Google shows a tenth at once and all of them 6 hours after the end of the hour.
    property.hours = Object.fromEntries(Array.from({ length: 24 }, (_, back) => NOON + (i - 1 - back) * HOUR).map((ts) => [inNewYork(ts), ts + 7 * HOUR <= now ? 100 : 10]));
    sent.push(...users(await collect(now)));
  }
  expect(sent).toEqual(Array.from({ length: 8 }, (_, i) => [NOON + (i - 7) * HOUR, 100]));
});

test("every hour since the last run that worked is sent, as far back as the server takes it", async () => {
  const { collect, property, answer } = machine();
  await collect(NOON);
  property.hours = Object.fromEntries(Array.from({ length: 60 * 24 }, (_, i) => [inNewYork(NOON + (i - 10 * 24) * HOUR), i]));
  answer(() => new Response("", { status: 503 }));
  expect((await problem(collect(NOON + HOUR))).state).toBe("error");
  answer(() => undefined);
  // Three days, so the report has to begin before yesterday.
  const three = users(await collect(NOON + 3 * DAY));
  expect(three).toEqual(Array.from({ length: 72 }, (_, i) => [NOON + (i - 6) * HOUR, 10 * 24 + i - 6]));
  expect(users(await collect(NOON + 3 * DAY + 5 * MIN))).toEqual([]);
  const late = users(await collect(NOON + 43 * DAY));
  expect(late[0][0]).toBeGreaterThan(NOON + 13 * DAY);
  expect(late[0][0]).toBeLessThan(NOON + 13 * DAY + 3 * HOUR);
  expect(late.at(-1)![0]).toBe(NOON + 43 * DAY - 7 * HOUR);
});

test("active users of an hour that Google has finished and today so far, only with calls on the list", async () => {
  const { collect, calls } = machine({ hours: { "2026122223": 4, "2026122300": 9, "2026122301": 2 }, days: { "20261123": ["7", "7", "7"], "20261124": ["1", "2", "3"], "20261222": ["80", "99", "300"], "20261223": ["41", "57", "160"] } });
  const sent = await collect(NOON + 5 * MIN); // 7:05 in New York
  expect(sent.definitions).toEqual([
    { key: "analytics.active_users", type: "series", unit: "count", label: "Active users per hour, 6 hours behind", intervalSec: 10_800 },
    { key: "analytics.today", type: "latest", label: "Visitors today", intervalSec: 3600 },
    { key: "analytics.by_day", type: "latest", label: "Visitors, sessions and page views per day", intervalSec: 3600 },
  ]);
  expect(sent.points).toEqual([{ key: "analytics.active_users", ts: NOON - 7 * HOUR, value: 9 }]);
  expect(doc(sent, "analytics.today")).toEqual({ date: "2026-12-23", time_zone: "America/New_York", active_users: 41, sessions: 57, page_views: 160 });
  const { days } = doc(sent, "analytics.by_day");
  expect(days).toHaveLength(30);
  expect([days[0], days[1], days[28], days[29]]).toEqual([
    { date: "2026-11-24", visitors: 1, sessions: 2, page_views: 3 },
    { date: "2026-11-25", visitors: 0, sessions: 0, page_views: 0 },
    { date: "2026-12-22", visitors: 80, sessions: 99, page_views: 300 },
    { date: "2026-12-23", visitors: 41, sessions: 57, page_views: 160 },
  ]);
  expect(calls).toHaveLength(3); // the sign-in and one report each
  expectListed("Google Analytics", calls);
  expect(calls.at(-1)!.url.href).toBe(`${DATA}/v1beta/properties/123456:runReport`);
  expect(calls.at(-1)!.body).toMatchObject({ dateRanges: [{ startDate: "2026-11-24", endDate: "2026-12-23" }] });
  expect(JSON.stringify(sent)).not.toMatch(/made-up|123456/);
});

test("the sign-in asks for reading Analytics and nothing else, and goes to Google whatever the file says", async () => {
  const { collect, calls } = machine();
  await collect();
  const { url, body } = calls[0];
  expect(url.href).toBe(`${LOGIN}/token`);
  expect(body.grant_type).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
  expect(JSON.parse(Buffer.from(body.assertion.split(".")[1], "base64url").toString())).toEqual({
    iss: "made-up@example.com",
    scope: "https://www.googleapis.com/auth/analytics.readonly",
    aud: `${LOGIN}/token`,
    iat: NOON,
    exp: NOON + HOUR,
  });
  for (const call of calls) expect(JSON.stringify([...call.headers, call.body])).not.toContain("PRIVATE KEY");
});

test("the hour and the day are those of the property, also with half hours, at midnight and at a clock change", async () => {
  const last = async (timeZone: string, now: number, hours: Record<string, number>) => {
    const sent = await machine({ timeZone, hours }).collect(now);
    return [sent.points![0].ts, sent.points![0].value, doc(sent, "analytics.today").date];
  };
  // Six hours before 12:05 UTC it is 11:35 in India: the last full hour there is 10:00 to 11:00, which is 4:30 to 5:30 UTC.
  expect(await last("Asia/Kolkata", NOON + 5 * MIN, { "2026122310": 5, "2026122311": 99 })).toEqual([NOON - 7.5 * HOUR, 5, "2026-12-23"]);
  const midnight = NOON - 7 * HOUR; // in New York
  expect(await last("America/New_York", midnight + 6 * HOUR, { "2026122223": 3, "2026122300": 99 })).toEqual([midnight - HOUR, 3, "2026-12-23"]);
  expect(await last("America/New_York", midnight, { "2026122217": 3, "2026122218": 99 })).toEqual([midnight - 7 * HOUR, 3, "2026-12-23"]);
  // On Nov 1, 2026, New York has the hour from 1:00 to 2:00 twice.
  expect(await last("America/New_York", Date.UTC(2026, 10, 1, 13) / 1000, { "2026110101": 8, "2026110100": 99 })).toEqual([Date.UTC(2026, 10, 1, 6) / 1000, 8, "2026-11-01"]);
});

test("an empty property sends zeros", async () => {
  const sent = await machine().collect();
  expect(points(sent)).toEqual({ "analytics.active_users": 0 });
  expect(doc(sent, "analytics.today")).toMatchObject({ active_users: 0, sessions: 0, page_views: 0 });
  expect(doc(sent, "analytics.by_day").days).toEqual(Array.from({ length: 30 }, () => ({ date: expect.any(String), visitors: 0, sessions: 0, page_views: 0 })));
  expect(sent.note).toBeUndefined();
});

test("a report with more than one page is read to its end, and one that stops early is an error", async () => {
  const hours = Object.fromEntries(Array.from({ length: 48 }, (_, i) => [`202612${22 + Math.floor(i / 24)}${String(i % 24).padStart(2, "0")}`, i]));
  const { collect, calls, answer } = machine({ hours });
  expect(points(await collect(NOON + 17 * HOUR))["analytics.active_users"]).toBe(41); // midnight in New York: the hour from 5 PM
  expect(calls.filter((c) => c.body.dimensions?.[0].name === "dateHour").map((c) => Number(c.body.offset ?? 0))).toEqual([0, 20, 40]);
  answer(({ body }) => (body.dimensions && body.offset ? Response.json({ metadata: { timeZone: "UTC" }, rowCount: 48 }) : undefined));
  expect((await problem(collect(NOON))).state).toBe("error");
  answer(({ body }) => (body.dimensions && body.offset ? new Response("", { status: 503 }) : undefined));
  expect((await problem(collect(NOON))).state).toBe("error");
});

test("a redirect is not followed, so the signed request and the sign-in stay with Google", async () => {
  const { collect, answer } = machine();
  for (const origin of [LOGIN, DATA]) {
    const { requests, redirect } = stranger({ access_token: "made-up-token", metadata: { timeZone: "UTC" } });
    answer(({ url }) => (url.origin === origin ? redirect() : undefined));
    expect((await problem(collect(NOON))).state).toBe("error");
    expect(requests).toEqual([]);
  }
});

test("a missing, wrong or refused key", async () => {
  const { collect, calls, answer } = machine();
  for (const file of ["", "not JSON", "null", "{}", { ...FILE, type: "authorized_user" }, { ...FILE, private_key: "secret words" }]) {
    const { state, text } = await problem(collect(NOON, file));
    expect([state, text]).toEqual(["permission_needed", expect.stringContaining("vindu secret set ANALYTICS_KEY < key.json")]);
    expect(text).not.toContain("secret words");
  }
  expect(calls).toEqual([]);
  const other = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  expect(await problem(collect(NOON, { ...FILE, private_key: other.privateKey }))).toEqual({ state: "permission_needed", text: expect.stringContaining("refused the key") });
  answer(({ url }) => (url.origin === DATA ? Response.json({ error: { message: "made-up@example.com has no access to 123456" } }, { status: 403 }) : undefined));
  const viewer = await problem(collect(NOON));
  expect(viewer).toEqual({ state: "permission_needed", text: expect.stringContaining("Viewer") });
  expect(viewer.text).not.toMatch(/made-up|123456/);
});

test("a rate limit, a broken answer and no network are errors, and no number is sent", async () => {
  const { collect, answer, stop } = machine({ hours: { "2026122300": 9 } });
  const broken: [string, (call: Call) => boolean, () => Response][] = [
    ["too many", ({ url }) => url.origin === DATA, () => Response.json({ error: { status: "RESOURCE_EXHAUSTED" } }, { status: 429 })],
    ["understand", ({ url }) => url.origin === LOGIN, () => Response.json({})],
    ["understand", ({ url }) => url.origin === DATA, () => new Response('{"rows":[')],
    ["understand", ({ url }) => url.origin === DATA, () => Response.json({ rows: [] })],
    ["understand", ({ url }) => url.origin === DATA, () => Response.json({ metadata: { timeZone: "Nowhere/Else" } })],
    ["understand", ({ body }) => !!body.dimensions, () => Response.json({ metadata: { timeZone: "America/New_York" }, rowCount: 1, rows: [{ dimensionValues: [{ value: "2026122300" }], metricValues: [{ value: "many" }] }] })],
    ["understand", ({ url, body }) => url.origin === DATA && body.dimensions[0].name === "date", () => Response.json({ metadata: {}, rowCount: 1, rows: [{ metricValues: [{ value: "3" }] }] })],
  ];
  for (const [text, which, answerWith] of broken) {
    answer((call) => (which(call) ? answerWith() : undefined));
    expect(await problem(collect(NOON))).toEqual({ state: "error", text: expect.stringContaining(text) });
  }
  await stop();
  expect(await problem(collect(NOON))).toEqual({ state: "error", text: expect.stringContaining("could not be reached") });
});

test("numbers that Google holds back are named", async () => {
  expect((await machine({ metadata: { subjectToThresholding: true } }).collect()).note).toContain("Google holds back");
});

test("options: the property id, and nothing that only looks like one", () => {
  const source = analytics();
  const type = (args: string[], before?: unknown) => source.options!(args, before);
  expect(type(["--property", "123456"])).toEqual({ property: "123456" });
  expect(type([], { property: "123456" })).toEqual({ property: "123456" });
  expect(type(["--property", "7"], { property: "123456" })).toEqual({ property: "7" });
  for (const wrong of [[], ["--property", "G-ABC123"], ["--property", ""], ["--property", "1/../2"]]) expect(() => type(wrong)).toThrow("vindu source on analytics --property <id>");
  expect(source.describe!({ property: "123456" })).toEqual(["Property 123456"]);
  expect(source.secrets).toEqual(["ANALYTICS_KEY"]);
  expect(source.onByDefault).toBe(false);
});
