// Visitors of one Google Analytics property, read with a service account that the owner made and added as a viewer.
import { createPrivateKey, sign } from "node:crypto";
import { parseArgs } from "node:util";
import type { Fetch } from "../client";
import { LIMITS, type Definition, type Point } from "../protocol";
import { callProvider, unexpected } from "./provider";
import { SourceProblem, type Source } from "./source";

const LOGIN = "https://oauth2.googleapis.com/token";
const API = "https://analyticsdata.googleapis.com/v1beta";
const SCOPE = "https://www.googleapis.com/auth/analytics.readonly";
const HOUR = 3600;
/** Google needs 2 to 6 hours for new visits, and the first number the server gets for an hour stays. */
const DELAY = 6 * HOUR;
const USAGE = "vindu source on analytics --property <id>";
const NEW_KEY = "Type, with the name of the file from Google: vindu secret set ANALYTICS_KEY < key.json";

const definitions: Definition[] = [
  // The board calls data late after three intervals. The newest hour began up to 8.5 hours ago.
  { key: "analytics.active_users", type: "series", unit: "count", label: "Active users per hour, 6 hours behind", intervalSec: 3 * HOUR },
  { key: "analytics.today", type: "latest", label: "Visitors today", intervalSec: HOUR },
];

type Options = { property: string };

export function analytics({ fetch = globalThis.fetch as Fetch } = {}): Source {
  return {
    name: "analytics",
    everySec: HOUR,
    onByDefault: false,
    usage: USAGE,
    secrets: ["ANALYTICS_KEY"],
    options(args, before?: Options): Options {
      const { property = before?.property } = parseArgs({ args, options: { property: { type: "string" } } }).values;
      if (!property || !/^\d+$/.test(property)) throw new Error(`Name the property by its ID, which has digits only and stands in Google Analytics under Admin, Property details: ${USAGE}`);
      return { property };
    },
    describe: ({ property }: Options) => [`Property ${property}`],

    async collect({ now, since, options, secrets, signal }) {
      const assertion = signedRequest(secrets.ANALYTICS_KEY, now);
      const login = await callProvider(fetch, "Google", LOGIN, { method: "POST", body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }), signal });
      if (login.status !== 200) throw new SourceProblem("permission_needed", `Google refused the key. It may be deleted, or the clock of this machine is wrong. For another key: ${NEW_KEY}`);
      const token = login.body?.access_token;
      if (typeof token !== "string") throw unexpected("Google");

      async function ask(question: object): Promise<any> {
        const { status, body } = await callProvider(fetch, "Google", `${API}/properties/${(options as Options).property}:runReport`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(question),
          signal,
        });
        if (status === 401 || status === 403) throw new SourceProblem("permission_needed", "Google does not let this key read the property. Add the service account as a Viewer of the property, turn on the Google Analytics Data API in its project, and check the property ID.");
        if (status !== 200 || typeof body?.metadata?.timeZone !== "string") throw unexpected("Google");
        return body;
      }

      // Every hour that has become ready since the last run that worked. In the first run it is one.
      const from = Math.max(since === undefined ? now - DELAY - HOUR : since - DELAY, now - LIMITS.pointMaxAgeSec + 2 * HOUR);
      const startDate = `${Math.ceil((now - from) / 86_400) + 1}daysAgo`;
      const rows: any[] = [];
      let report;
      do {
        report = await ask({ dateRanges: [{ startDate, endDate: "today" }], dimensions: [{ name: "dateHour" }], metrics: [{ name: "activeUsers" }], offset: String(rows.length) });
        const { rows: more = [], rowCount = 0 } = report;
        if (!Array.isArray(more) || (!more.length && rows.length < rowCount)) throw unexpected("Google");
        rows.push(...more);
      } while (rows.length < report.rowCount);
      const { timeZone } = report.metadata;

      // Hours of the property, which do not begin with ours everywhere.
      const startOfHour = (at: number) => at - (at % 60) - Number(localTime(at, timeZone).minute) * 60;
      const points: Point[] = [];
      for (let ts = startOfHour(startOfHour(now - DELAY) - 1); ts > from - HOUR; ts = startOfHour(ts - 1)) {
        const { year, month, day, hour } = localTime(ts, timeZone);
        // Google sends no row for an hour without visitors.
        const row = rows.find((r) => r?.dimensionValues?.[0]?.value === `${year}${month}${day}${hour}`);
        points.unshift({ key: "analytics.active_users", ts, value: number(row, 0) });
      }
      const today = localTime(now, timeZone);
      const date = `${today.year}-${today.month}-${today.day}`;
      const sums = await ask({ dateRanges: [{ startDate: date, endDate: date }], metrics: ["activeUsers", "sessions", "screenPageViews"].map((name) => ({ name })) });
      const [active_users, sessions, page_views] = [0, 1, 2].map((i) => number(sums.rows?.[0], i));

      const heldBack = [report, sums].some(({ metadata }) => metadata.subjectToThresholding);
      return {
        definitions,
        points,
        snapshots: [{ key: "analytics.today", ts: now, doc: { date, time_zone: timeZone, active_users, sessions, page_views } }],
        note: heldBack ? "Google holds back small numbers to protect visitors, so the numbers can be too low." : undefined,
      };
    },
  };
}

/** 0 without a row, because Google leaves out what is empty. */
function number(row: any, i: number): number {
  if (row === undefined) return 0;
  const text = row?.metricValues?.[i]?.value;
  if (typeof text !== "string" || !/^\d+$/.test(text)) throw unexpected("Google");
  return Number(text);
}

function localTime(at: number, timeZone: string): Record<string, string> {
  let format;
  try {
    format = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  } catch {
    throw unexpected("Google");
  }
  return Object.fromEntries(format.formatToParts(at * 1000).map(({ type, value }) => [type, value]));
}

/** Google's sign-in for service accounts: a request signed with the key. The key itself stays here. */
function signedRequest(file: string | undefined, now: number): string {
  if (!file) throw new SourceProblem("permission_needed", `There is no key for Google Analytics yet. ${NEW_KEY}`);
  try {
    const { type, client_email, private_key } = JSON.parse(file);
    if (type !== "service_account" || typeof client_email !== "string") throw new Error("another file");
    const key = createPrivateKey(private_key);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    // The address is ours, not the one in the file, so the request goes nowhere else.
    const text = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: client_email, scope: SCOPE, aud: LOGIN, iat: now, exp: now + HOUR })}`;
    return `${text}.${sign("RSA-SHA256", Buffer.from(text), key).toString("base64url")}`;
  } catch {
    throw new SourceProblem("permission_needed", `The stored key is not the JSON file of a Google service account. ${NEW_KEY}`);
  }
}
