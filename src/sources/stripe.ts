// Recurring revenue, active subscriptions and revenue, with a restricted key that can only read. The rules for each
// number are in docs/permissions.md.
import { createHash } from "node:crypto";
import type { Fetch } from "../client";
import { LIMITS, type Definition, type Point, type Snapshot } from "../protocol";
import { callProvider, last30Days, localTime, unexpected } from "./provider";
import { SourceProblem, shorten, type Source } from "./source";

const API = "https://api.stripe.com";
/** The last version in which one call for subscriptions can bring each coupon with its products. Newer ones put it a level deeper than Stripe expands. */
const VERSION = "2025-08-27.basil";
const HOUR = 3600;
/** Stripe may show a payment only after its hour, and the clock of this machine can be ahead. So this much is read again. */
const LATE_SEC = HOUR;
const MAX_PRODUCTS = 100;
const NEW_KEY = 'Make a key at https://dashboard.stripe.com/apikeys with "Create secret key" and choose custom permissions, not full access. The key then starts with rk_. Type: vindu secret set STRIPE_KEY';

/** Currencies whose smallest unit is not a hundredth, as Stripe writes them. */
const DIGITS: Record<string, number> = {
  ...Object.fromEntries(["bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "vnd", "vuv", "xaf", "xof", "xpf"].map((c) => [c, 0])),
  ...Object.fromEntries(["bhd", "jod", "kwd", "omr", "tnd"].map((c) => [c, 3])),
};

/** Charges that had not worked yet in the last run, and those of its last LATE_SEC that were counted. */
type Memory = { waiting: string[]; counted?: string[]; days?: Days };
/** Revenue per day. Every hour adds to it. What was before the first hour is read once, the newest first, in as many runs as it takes. */
type Days = {
  /** Says without its name which account, currency and time zone the sums are from. */
  of: string;
  /** The first hour that was added, and the end of the last one. */
  begin: number;
  to: number;
  /** Per date, in the currency's smallest unit. */
  sums: Record<string, number>;
  /** The last charge that was read of the time before, and its date. That date and those before it are not complete. */
  unread?: { after?: string; date: string };
  /** Waiting payments of the time before. They count when they have worked. */
  skip: string[];
  /** The last date with an amount in another currency. */
  other?: string;
};
type Query = Record<string, string | number | string[]>;

/** `pages` and `seconds` limit how much of the time before the first hour one run reads. */
export function stripe({ fetch = globalThis.fetch as Fetch, pages = 100, seconds = 60 } = {}): Source {
  return {
    name: "stripe",
    everySec: HOUR,
    onByDefault: false,
    usage: "vindu source on stripe",
    secrets: ["STRIPE_KEY"],

    async collect({ now, slot, since, secrets, memory: before, signal }) {
      const key = secrets.STRIPE_KEY;
      if (!key) throw new SourceProblem("permission_needed", `There is no Stripe key yet. ${NEW_KEY}`);
      // Before any call, so a key that could do more is not even sent to Stripe.
      if (key.startsWith("sk_")) throw new SourceProblem("permission_needed", `The stored key has full access, so it could also change things. ${NEW_KEY}`);
      if (!key.startsWith("rk_")) throw new SourceProblem("permission_needed", `The stored key is not a Stripe key with limited permissions. ${NEW_KEY}`);

      /** Undefined when Stripe does not have it. */
      async function get(path: string, query: Query = {}): Promise<any> {
        const search = new URLSearchParams(Object.entries(query).flatMap(([name, value]) => [value].flat().map((v): [string, string] => [name, String(v)])));
        const { status, body } = await callProvider(fetch, "Stripe", `${API}${path}?${search}`, { headers: { authorization: `Bearer ${key}`, "stripe-version": VERSION }, signal });
        if (status === 401) throw new SourceProblem("permission_needed", `Stripe refused the key. ${NEW_KEY}`);
        if (status === 403) {
          // Stripe's own sentence holds the account, so only the name of the permission is shown.
          const name = /\brak_[a-z_]+/.exec(String(body?.error?.message))?.[0];
          throw new SourceProblem("permission_needed", `The Stripe key lacks a permission${name ? `, which Stripe calls ${name}` : ""}. The board lists the permissions under Sources. Change the key at https://dashboard.stripe.com/apikeys`);
        }
        if (status === 404) return undefined;
        if (status !== 200 || !body) throw unexpected("Stripe");
        return body;
      }

      async function getPage(path: string, query: Query): Promise<{ data: any[]; has_more: boolean }> {
        const page = await get(path, { ...query, limit: 100 });
        if (!Array.isArray(page?.data) || (page.has_more && !page.data.length)) throw unexpected("Stripe");
        return page;
      }

      async function list(path: string, query: Query): Promise<any[]> {
        const all: any[] = [];
        for (let after = {}; ; after = { starting_after: all.at(-1).id }) {
          const page = await getPage(path, { ...query, ...after });
          all.push(...page.data);
          if (!page.has_more) return all;
        }
      }

      const account = await get("/v1/account");
      const currency = account?.default_currency;
      if (typeof currency !== "string" || !/^[a-z]{3}$/.test(currency)) throw unexpected("Stripe");
      const digits = DIGITS[currency] ?? 2;
      const money = (smallest: number) => Number((smallest / 10 ** digits).toFixed(digits));

      // --- Subscriptions ---

      const coupons = ["data.discounts.coupon.applies_to", "data.discounts.coupon.currency_options"];
      const active = (await list("/v1/subscriptions", { "expand[]": coupons })).filter(({ status }) => status === "active" || status === "past_due");
      const own = active.filter((sub) => sub.currency === currency);
      const products = new Map<string, { smallest: number; subscriptions: number }>();
      let unclear = 0;
      let byUsage = false;
      for (const sub of own) {
        let items = sub.items?.data;
        if (!Array.isArray(items)) throw unexpected("Stripe");
        // Not all items are in the first answer, or it lacks the coupon of an item or the price in this currency.
        if (sub.items.has_more || items.some((item) => item.discounts?.length || item.price?.currency !== currency)) items = await list("/v1/subscription_items", { subscription: sub.id, "expand[]": [...coupons, "data.price.currency_options"] });
        const parts = monthly(items, sub.discounts, currency, now);
        if (!parts) {
          unclear++;
          continue;
        }
        byUsage ||= parts.some((part) => part.usage);
        for (const product of new Set(parts.map((part) => part.product))) {
          const sum = products.get(product) ?? { smallest: 0, subscriptions: 0 };
          for (const part of parts) if (part.product === product) sum.smallest += part.smallest;
          sum.subscriptions++;
          products.set(product, sum);
        }
      }

      // --- Charges ---

      const isWaiting = (charge: any) => charge.status === "pending" || (charge.status === "succeeded" && !charge.captured && !charge.refunded);
      const revenue = new Map<number, number>();
      const hasWorked = (charge: any) => charge.status === "succeeded" && charge.captured;
      // A copy, because a run that fails must not change what the last one knew.
      let { waiting = [], counted, days } = structuredClone(before ?? {}) as Partial<Memory>;
      const from = Math.max(since ?? slot - HOUR, slot - LIMITS.pointMaxAgeSec + HOUR);

      const timeZone: string = account.settings?.dashboard?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
      const dateOf = (at: number) => {
        const { year, month, day } = localTime(at, timeZone, "Stripe");
        return `${year}-${month}-${day}`;
      };
      const of = createHash("sha256").update([account.id, key.slice(0, "rk_live_".length), currency, timeZone].join(" ")).digest("hex");
      // After a gap, a new pairing or another account, all days are read again.
      if (days?.of !== of || days.to !== from || from > slot) {
        const begin = Math.min(from, slot);
        days = { of, begin, to: slot, sums: {}, unread: { date: dateOf(begin) }, skip: waiting };
      }
      const perDay = days;
      const wasWaiting = new Set(waiting);

      const addToDay = (charge: any, at: number) => {
        if (!hasWorked(charge)) return;
        if (!Number.isInteger(charge.amount_captured)) throw unexpected("Stripe");
        const date = dateOf(at);
        if (charge.currency === currency) perDay.sums[date] = (perDay.sums[date] ?? 0) + charge.amount_captured;
        else if (date > (perDay.other ?? "")) perDay.other = date;
      };
      /** `at` is the time at which it counts. */
      const add = (charge: any, at: number) => {
        // One from before the first hour comes below, with the time before.
        if (charge.created >= perDay.begin || wasWaiting.has(charge.id)) addToDay(charge, at);
        if (!hasWorked(charge) || charge.currency !== currency) return;
        const hour = Math.floor(at / HOUR) * HOUR;
        revenue.set(hour, revenue.get(hour)! + charge.amount_captured);
      };
      if (from < slot) {
        for (let hour = from; hour < slot; hour += HOUR) revenue.set(hour, 0);
        // Not after a new pairing: the new device gets its first hour in full.
        const known = from === since && counted && new Set(counted);
        const charges = await list("/v1/charges", { "created[gte]": known ? from - LATE_SEC : from, "created[lt]": slot });
        for (const charge of charges) if (!known || !known.has(charge.id)) add(charge, charge.created < from ? slot - HOUR : charge.created);
        // shortcut: one call per waiting payment, change it when an account has hundreds of bank debits on the way
        const asked = [];
        const read = new Set(charges.map(({ id }) => id));
        for (const id of waiting) if (!read.has(id)) asked.push(await get(`/v1/charges/${encodeURIComponent(id)}`));
        for (const charge of asked) if (charge) add(charge, slot - HOUR);
        waiting = [...asked, ...charges].filter((charge) => charge && isWaiting(charge)).map(({ id }) => id);
        counted = charges.filter((charge) => hasWorked(charge) && charge.created >= slot - LATE_SEC).map(({ id }) => id);
      } else if (from > slot) counted = undefined; // The clock went back, so these are of another hour.
      perDay.to = slot;

      const dates = last30Days(dateOf(now));
      const stopAt = performance.now() + seconds * 1000;
      for (let read = 0; perDay.unread && perDay.unread.date >= dates[0] && read < pages && (!read || performance.now() < stopAt); read++) {
        const { after } = perDay.unread;
        let page;
        try {
          page = await getPage("/v1/charges", { "created[gte]": now - LIMITS.pointMaxAgeSec - HOUR, "created[lt]": perDay.begin, ...(after && { starting_after: after }) });
        } catch {
          break; // The next run goes on from here. All other numbers are good.
        }
        for (const charge of page.data) if (!perDay.skip.includes(charge.id)) addToDay(charge, charge.created);
        const last = page.data.at(-1);
        perDay.unread = page.has_more ? { after: last.id, date: dateOf(last.created) } : undefined;
      }
      const { unread, other } = perDay;
      const isAllRead = !unread || unread.date < dates[0];
      if (isAllRead) Object.assign(perDay, { unread: undefined, skip: [] });
      perDay.sums = Object.fromEntries(dates.map((date) => [date, perDay.sums[date] ?? 0]));
      // A day that is not complete is left out, so no number is too low.
      const complete = dates.filter((date) => isAllRead || date > unread.date).map((date) => ({ date, revenue: money(perDay.sums[date]) }));
      const otherCurrency = active.length > own.length || (other !== undefined && other >= dates[0]);

      // --- What is sent ---

      const series = (key: string, unit: string, label: string): Definition => ({ key: `stripe.${key}`, type: "series", unit, label, intervalSec: HOUR });
      const definitions: Definition[] = [
        series("mrr", currency, "Monthly recurring revenue"),
        series("active_subscriptions", "count", "Active subscriptions"),
        series("revenue", currency, "Revenue"),
        { key: "stripe.by_product", type: "latest", label: "Recurring revenue by product", intervalSec: HOUR },
        { key: "stripe.by_day", type: "latest", label: "Revenue per day", intervalSec: HOUR },
      ];
      const points: Point[] = [{ key: "stripe.active_subscriptions", ts: now, value: active.length }];
      const sold = [...products].sort(([, a], [, b]) => b.smallest - a.smallest);
      if (!unclear) points.push({ key: "stripe.mrr", ts: now, value: money(sold.reduce((sum, [, { smallest }]) => sum + smallest, 0)) });
      for (const [ts, smallest] of revenue) points.push({ key: "stripe.revenue", ts, value: money(smallest) });

      const code = currency.toUpperCase();
      const notes = [
        key.startsWith("rk_test_") && "This key reads Stripe's test data, not real payments.",
        otherCurrency && `Only ${code}, the default currency of the account, is counted. There are amounts in others.`,
        byUsage && "Prices by usage are not part of the recurring revenue.",
        !isAllRead && `Revenue per day has ${complete.length} of 30 days so far, and the days before them are not complete. Every run reads more of them.`,
      ];
      const snapshots: Snapshot[] = complete.length ? [{ key: "stripe.by_day", ts: now, doc: { currency, days: complete } }] : [];
      if (!unclear) snapshots.push({ key: "stripe.by_product", ts: now, doc: { currency, items: await split(sold) } });
      return {
        definitions,
        points,
        snapshots,
        memory: { waiting, counted, days } satisfies Memory,
        note: notes.filter(Boolean).join(" ") || undefined,
        problem: unclear ? new SourceProblem("error", `The amount of ${unclear} ${unclear === 1 ? "subscription" : "subscriptions"} cannot be worked out, so no recurring revenue is sent. Active subscriptions and revenue are.`) : undefined,
      };

      /** The largest products with their names. The rest is one line, so the split adds up. */
      async function split(sold: [string, { smallest: number; subscriptions: number }][]) {
        const shown = sold.length > MAX_PRODUCTS ? sold.slice(0, MAX_PRODUCTS - 1) : sold;
        const rest = sold.slice(shown.length).map(([, sum]) => sum);
        const names = new Map(shown.length ? (await list("/v1/products", { "ids[]": shown.map(([id]) => id) })).map(({ id, name }) => [id, name]) : []);
        const items = shown.map(([id, sum]) => ({ name: shorten(String(names.get(id) ?? "A deleted product")), mrr: money(sum.smallest), subscriptions: sum.subscriptions }));
        if (rest.length) items.push({ name: "All others", mrr: money(rest.reduce((sum, r) => sum + r.smallest, 0)), subscriptions: rest.reduce((sum, r) => sum + r.subscriptions, 0) });
        return items;
      }
    },
  };
}

/** What one item brings in per month, in the currency's smallest unit. */
type Part = { product: string; smallest: number; months: number; usage: boolean };

/** Undefined when it cannot be known. */
function monthly(items: any[], discounts: any[], currency: string, now: number): Part[] | undefined {
  const parts: Part[] = [];
  for (const { price, quantity = 1, discounts: own } of items) {
    const months = monthsOf(price?.recurring);
    if (!months) return undefined;
    const part: Part = { product: price.product, smallest: 0, months, usage: price.recurring.usage_type === "metered" };
    if (!part.usage) {
      const amount = price.currency === currency ? price : price.currency_options?.[currency];
      const each = amount?.unit_amount_decimal ?? amount?.unit_amount;
      if (each === null || each === undefined || price.transform_quantity) return undefined;
      part.smallest = (Number(each) * quantity) / months;
      if (!Number.isFinite(part.smallest)) return undefined;
    }
    if (!takeOff([part], own, currency, now)) return undefined;
    parts.push(part);
  }
  return takeOff(parts, discounts, currency, now) ? parts : undefined;
}

function monthsOf(recurring?: { interval: string; interval_count?: number } | null): number | undefined {
  const one = { day: 12 / 365, week: 12 / 52, month: 1, year: 12 }[recurring?.interval ?? ""];
  return one && one * (recurring?.interval_count ?? 1);
}

/** Lowers the parts by each discount that repeats. False when a discount is not clear. */
function takeOff(parts: Part[], discounts: any[] = [], currency: string, now: number): boolean {
  for (const discount of discounts) {
    if (discount?.end && discount.end <= now) continue;
    const coupon = discount?.coupon;
    if (coupon?.duration === "once") continue;
    if (coupon?.duration !== "forever" && coupon?.duration !== "repeating") return false;
    const only = coupon.applies_to?.products;
    const hit = only?.length ? parts.filter((part) => only.includes(part.product)) : parts;
    if (typeof coupon.percent_off === "number") {
      for (const part of hit) part.smallest *= 1 - coupon.percent_off / 100;
      continue;
    }
    const off = coupon.currency === currency ? coupon.amount_off : coupon.currency_options?.[currency]?.amount_off;
    // A fixed amount goes off each invoice. With different periods or usage on it, nobody knows how much per month.
    if (typeof off !== "number" || hit.some((part) => part.usage || part.months !== hit[0].months)) return false;
    const sum = hit.reduce((total, part) => total + part.smallest, 0);
    for (const part of hit) part.smallest *= sum && Math.max(0, 1 - off / part.months / sum);
  }
  return true;
}
