import { expect, setDefaultTimeout, test } from "bun:test";
import type { Collected } from "../../src/sources";
import { stripe } from "../../src/sources/stripe";
import { DAY, doc, HOUR, MIN, NOON, points, runner } from "../sources-local/helpers";
import { expectListed, problem, provider, stranger, type Call } from "./helpers";

setDefaultTimeout(30_000);

const KEY = "rk_live_made_up";
const secrets = { STRIPE_KEY: KEY };

type Item = { id: string; quantity?: number; discounts: any[]; price: any };
type Sub = { id: string; status: string; currency: string; discounts: any[]; items: Item[] };
type Charge = { id: string; created: number; status: string; captured: boolean; refunded: boolean; currency: string; amount: number; amount_captured: number };

let n = 0;
const price = (amount: number | null, more: any = {}) => ({ product: "prod_shop", currency: "usd", billing_scheme: "per_unit", unit_amount: amount, unit_amount_decimal: amount === null ? null : String(amount), transform_quantity: null, ...more, recurring: { interval: "month", interval_count: 1, usage_type: "licensed", ...more.recurring } });
const itemOf = (p: any, more: Partial<Item> = {}): Item => ({ id: `si_${n++}`, quantity: 1, discounts: [], price: p, ...more });
const sub = (items: Item[], more: Partial<Sub> = {}): Sub => ({ id: `sub_${n++}`, status: "active", currency: "usd", discounts: [], items, ...more });
const discount = (coupon: any, end: number | null = null) => ({ id: `di_${n++}`, end, coupon: { duration: "forever", percent_off: null, amount_off: null, currency: null, ...coupon } });
const charge = (created: number, amount: number, more: Partial<Charge> = {}): Charge => ({ id: `ch_${n++}`, created, status: "succeeded", captured: true, refunded: false, currency: "usd", amount, amount_captured: amount, ...more });

type Setup = { subs?: Sub[]; charges?: Charge[]; products?: { id: string; name: string }[]; currency?: string; timezone?: string; pages?: number; seconds?: number };

/** Stripe with made-up data. Lists have pages, the newest charges come first, and what is only sent when it was asked for with expand[] is missing otherwise. */
function machine({ subs = [], charges = [], products = [{ id: "prod_shop", name: "Shop" }], currency = "usd", timezone = "America/New_York", ...limits }: Setup = {}) {
  const account = { id: "acct_made_up", subs, charges, products, currency, timezone };
  let special: (call: Call) => Response | undefined = () => undefined;
  const { fetch, calls, stop } = provider(["https://api.stripe.com"], (call) => {
    const { pathname, searchParams: q } = call.url;
    if (![KEY, "rk_test_made_up"].includes(call.headers.get("authorization")!.replace("Bearer ", ""))) return Response.json({ error: { message: `Invalid API Key provided: ${KEY}` } }, { status: 401 });
    const answer = special(call);
    if (answer) return answer;
    const expand = q.getAll("expand[]");
    const list = (all: any[]) => {
      const from = q.has("starting_after") ? all.findIndex((o) => o.id === q.get("starting_after")) + 1 : 0;
      const data = all.slice(from, from + Number(q.get("limit") ?? 10));
      return { object: "list", data, has_more: from + data.length < all.length };
    };
    const discounts = (all: any[]) => {
      if (!expand.some((e) => e.startsWith("data.discounts"))) return all.map((d) => d.id);
      return all.map((d) => {
        const { applies_to, currency_options, ...coupon } = d.coupon;
        return { ...d, coupon: { ...coupon, ...(expand.includes("data.discounts.coupon.applies_to") && { applies_to }), ...(expand.includes("data.discounts.coupon.currency_options") && { currency_options }) } };
      });
    };
    const bare = ({ currency_options, ...p }: any) => (expand.includes("data.price.currency_options") ? { ...p, currency_options } : p);
    if (expand.some((e) => e.split(".").length > 4)) return Response.json({ error: {} }, { status: 400 });
    if (pathname === "/v1/account") return { id: account.id, default_currency: account.currency, settings: account.timezone ? { dashboard: { timezone: account.timezone } } : null };
    if (pathname === "/v1/subscriptions") return list(account.subs.filter((s) => s.status !== "canceled").map((s) => ({ ...s, discounts: discounts(s.discounts), items: { data: s.items.slice(0, 10).map((i) => ({ ...i, price: bare(i.price), discounts: i.discounts.map((d) => d.id) })), has_more: s.items.length > 10 } })));
    if (pathname === "/v1/subscription_items") return list(account.subs.find((s) => s.id === q.get("subscription"))!.items.map((i) => ({ ...i, price: bare(i.price), discounts: discounts(i.discounts) })));
    if (pathname === "/v1/products") return list(account.products.filter((p) => q.getAll("ids[]").includes(p.id)));
    if (pathname === "/v1/charges") return list(account.charges.filter((c) => c.created >= Number(q.get("created[gte]")) && c.created < Number(q.get("created[lt]"))).toSorted((a, b) => b.created - a.created));
    const one = account.charges.find((c) => pathname === `/v1/charges/${c.id}`);
    return one ?? Response.json({ error: { code: "resource_missing" } }, { status: 404 });
  });
  const run = runner(stripe({ fetch, ...limits }));
  return { account, calls, stop, answer: (f: typeof special) => void (special = f), collect: (now = NOON, more: any = {}) => run(now, { secrets, ...more }) };
}
/** The days that are not 0. */
const revenueByDay = (sent: Collected) => Object.fromEntries(doc(sent, "stripe.by_day").days.filter((d: any) => d.revenue).map((d: any) => [d.date, d.revenue]));
const mrrOf = async (...subs: Sub[]) => {
  const sent = await machine({ subs }).collect();
  return sent.problem ? sent.problem.state : points(sent)["stripe.mrr"];
};

test("recurring revenue, active subscriptions, revenue and the split by product, only with calls on the list", async () => {
  const { collect, calls } = machine({
    subs: [
      sub([itemOf(price(1900))]),
      sub([itemOf(price(1900), { quantity: 3 }), itemOf(price(12000, { product: "prod_api", recurring: { interval: "year" } }))], { status: "past_due" }),
      sub([itemOf(price(5000), { discounts: [discount({ percent_off: 50 })] })]),
      ...["trialing", "incomplete", "unpaid", "paused", "canceled"].map((status) => sub([itemOf(price(99900))], { status })),
    ],
    charges: [charge(NOON - 5 * MIN, 1900), charge(NOON - 50 * MIN, 5750), charge(NOON - 30 * MIN, 999, { status: "failed", captured: false, amount_captured: 0 }), charge(NOON - 20 * MIN, 2000, { status: "pending", captured: false })],
    products: [{ id: "prod_shop", name: "Shop" }, { id: "prod_api", name: "API" }, { id: "prod_other", name: "Other one" }],
  });
  const first = await collect();
  expect(first.definitions).toEqual([
    { key: "stripe.mrr", type: "series", unit: "usd", label: "Monthly recurring revenue", intervalSec: 3600 },
    { key: "stripe.active_subscriptions", type: "series", unit: "count", label: "Active subscriptions", intervalSec: 3600 },
    { key: "stripe.revenue", type: "series", unit: "usd", label: "Revenue", intervalSec: 3600 },
    { key: "stripe.by_product", type: "latest", label: "Recurring revenue by product", intervalSec: 3600 },
    { key: "stripe.by_day", type: "latest", label: "Revenue per day", intervalSec: 3600 },
  ]);
  expect(first.points).toEqual([
    { key: "stripe.active_subscriptions", ts: NOON, value: 3 },
    { key: "stripe.mrr", ts: NOON, value: 111 },
    { key: "stripe.revenue", ts: NOON - HOUR, value: 76.5 },
  ]);
  expect(doc(first, "stripe.by_product")).toEqual({
    currency: "usd",
    items: [
      { name: "Shop", mrr: 101, subscriptions: 3 },
      { name: "API", mrr: 10, subscriptions: 1 },
    ],
  });
  expect(first).toMatchObject({ note: undefined, problem: undefined });
  await collect(NOON + HOUR); // asks for the payment that was waiting
  expectListed("Stripe", calls);
  expect(calls.every((c) => c.method === "GET" && c.headers.get("stripe-version") === "2025-08-27.basil")).toBe(true);
  expect(JSON.stringify(first)).not.toMatch(/rk_live|acct_|sub_|prod_/);
});

test("periods: every amount becomes one for a month", async () => {
  const each = (interval: string, interval_count = 1) => sub([itemOf(price(12000, { recurring: { interval, interval_count } }))]);
  expect(await mrrOf(each("month"))).toBe(120);
  expect(await mrrOf(each("month", 3))).toBe(40);
  expect(await mrrOf(each("year"))).toBe(10);
  expect(await mrrOf(each("year", 2))).toBe(5);
  expect(await mrrOf(each("week"))).toBe(520);
  expect(await mrrOf(each("day"))).toBe(3650);
  expect(await mrrOf(sub([itemOf(price(null, { unit_amount_decimal: "0.5" }), { quantity: 1000 })]))).toBe(5);
});

test("discounts that repeat are taken off, with their products and their end", async () => {
  const two = (discounts: any[], more: any = {}) => sub([itemOf(price(3000)), itemOf(price(1000, { product: "prod_api", ...more }))], { discounts });
  expect(await mrrOf(two([discount({ percent_off: 25 })]))).toBe(30);
  expect(await mrrOf(two([discount({ amount_off: 500, currency: "usd" })]))).toBe(35);
  expect(await mrrOf(two([discount({ percent_off: 50 }), discount({ amount_off: 500, currency: "usd" })]))).toBe(15);
  expect(await mrrOf(two([discount({ percent_off: 50, applies_to: { products: ["prod_api"] } })]))).toBe(35);
  expect(await mrrOf(two([discount({ amount_off: 9999, currency: "usd", applies_to: { products: ["prod_api"] } })]))).toBe(30);
  expect(await mrrOf(two([discount({ amount_off: 400, currency: "eur", currency_options: { usd: { amount_off: 600 } } })]))).toBe(34);
  expect(await mrrOf(two([discount({ percent_off: 50, duration: "once" })]))).toBe(40);
  expect(await mrrOf(two([discount({ percent_off: 50, duration: "repeating" }, NOON + DAY)]))).toBe(20);
  expect(await mrrOf(two([discount({ percent_off: 50, duration: "repeating" }, NOON)]))).toBe(40);
  expect(await mrrOf(sub([itemOf(price(12000, { recurring: { interval: "year" } }))], { discounts: [discount({ amount_off: 2400, currency: "usd" })] }))).toBe(8);
});

test("a subscription that cannot be worked out: no recurring revenue is sent, and vindu says so", async () => {
  const yearly = { recurring: { interval: "year" } };
  const unclear: Sub[] = [
    sub([itemOf(price(null, { billing_scheme: "tiered" }))]),
    sub([itemOf(price(1000, { transform_quantity: { divide_by: 10, round: "up" } }))]),
    sub([itemOf(price(1000, { recurring: { interval: "decade" } }))]),
    sub([itemOf({ ...price(1000), recurring: null })]),
    sub([itemOf(price(1000)), itemOf(price(1000, yearly))], { discounts: [discount({ amount_off: 100, currency: "usd" })] }),
    sub([itemOf(price(1000))], { discounts: [discount({ amount_off: 100, currency: "eur" })] }),
    sub([itemOf(price(1000))], { discounts: [discount({ percent_off: 10, duration: "sometimes" })] }),
    sub([itemOf(price(1000)), itemOf(price(5, { recurring: { usage_type: "metered" } }))], { discounts: [discount({ amount_off: 100, currency: "usd" })] }),
  ];
  for (const one of unclear) expect(await mrrOf(one)).toBe("error");
  const sent = await machine({ subs: [sub([itemOf(price(1900))]), unclear[0], unclear[1]], charges: [charge(NOON - MIN, 1900)] }).collect();
  expect(points(sent)).toEqual({ "stripe.active_subscriptions": 3, "stripe.revenue": 19 });
  expect(sent.snapshots!.map(({ key }) => key)).toEqual(["stripe.by_day"]);
  expect(revenueByDay(sent)).toEqual({ "2026-12-23": 19 });
  expect(sent.problem!.message).toContain("2 subscriptions");
});

test("prices by usage are left out, and vindu says so", async () => {
  const sent = await machine({ subs: [sub([itemOf(price(1000)), itemOf(price(5, { recurring: { usage_type: "metered" } }), { quantity: undefined })])] }).collect();
  expect(points(sent)["stripe.mrr"]).toBe(10);
  expect(sent.note).toContain("usage");
});

test("only the default currency counts as money, in its own unit, and others are named as missing", async () => {
  const eur = { currency: "eur" };
  const { collect } = machine({ currency: "eur", subs: [sub([itemOf(price(1000, eur))], eur), sub([itemOf(price(7000))])], charges: [charge(NOON - MIN, 1000, eur)] });
  const sent = await collect();
  expect(points(sent)).toEqual({ "stripe.active_subscriptions": 2, "stripe.mrr": 10, "stripe.revenue": 10 });
  expect(sent.definitions![0].unit).toBe("eur");
  expect(sent.note).toContain("EUR");
  expect((await machine({ charges: [charge(NOON - MIN, 1000, eur)] }).collect()).note).toContain("USD");
  // A price in more than one currency shows its first one. The amount for this subscription has to be asked for.
  const both = price(2000, { currency: "eur", currency_options: { usd: { unit_amount: 2500, unit_amount_decimal: "2500" } } });
  expect(await mrrOf(sub([itemOf(both)]))).toBe(25);

  const yen = machine({ currency: "jpy", charges: [charge(NOON - MIN, 1000, { currency: "jpy" })] });
  expect(points(await yen.collect())["stripe.revenue"]).toBe(1000);
  const dinar = machine({ currency: "kwd", charges: [charge(NOON - MIN, 1230, { currency: "kwd" })] });
  expect(points(await dinar.collect())["stripe.revenue"]).toBe(1.23);
});

test("lists with more than one page, and a subscription with more items than its first answer holds", async () => {
  const many = Array.from({ length: 12 }, () => itemOf(price(100)));
  const { collect, calls } = machine({ subs: [...Array.from({ length: 250 }, () => sub([itemOf(price(1000))])), sub(many)], charges: Array.from({ length: 201 }, (_, i) => charge(NOON - 1 - i, 100)) });
  expect(points(await collect())).toEqual({ "stripe.active_subscriptions": 251, "stripe.mrr": 2512, "stripe.revenue": 201 });
  expect(calls.filter((c) => c.url.pathname === "/v1/subscriptions")).toHaveLength(3);
});

test("more than 100 products: the rest is one line, so the split still adds up", async () => {
  const ids = Array.from({ length: 130 }, (_, i) => `prod_${i}`);
  const { collect } = machine({ subs: ids.map((product, i) => sub([itemOf(price(1000 + i * 100, { product }))])), products: ids.map((id) => ({ id, name: `Product ${id}` })) });
  const sent = await collect();
  const { items } = doc(sent, "stripe.by_product");
  expect(items).toHaveLength(100);
  expect(items.at(-1)).toMatchObject({ name: "All others", subscriptions: 31 });
  expect(items.reduce((sum: number, i: any) => sum + i.mrr, 0)).toBeCloseTo(points(sent)["stripe.mrr"], 6);
});

test("an empty account sends zeros", async () => {
  const { collect, calls } = machine();
  const sent = await collect();
  expect(points(sent)).toEqual({ "stripe.active_subscriptions": 0, "stripe.mrr": 0, "stripe.revenue": 0 });
  expect(doc(sent, "stripe.by_product")).toEqual({ currency: "usd", items: [] });
  expect(calls.some((c) => c.url.pathname === "/v1/products")).toBe(false);
});

test("revenue has one number for each full hour since the last run that worked", async () => {
  const { collect, account, answer } = machine();
  await collect(NOON);
  account.charges.push(charge(NOON + 10 * MIN, 100), charge(NOON + HOUR + 10 * MIN, 200), charge(NOON + HOUR + 20 * MIN, 300), charge(NOON + 3 * HOUR + MIN, 400));
  answer(() => new Response("", { status: 500 }));
  expect((await problem(collect(NOON + HOUR))).state).toBe("error");
  answer(() => undefined);
  const revenue = (sent: any) => sent.points.filter((p: any) => p.key === "stripe.revenue").map((p: any) => [p.ts, p.value]);
  expect(revenue(await collect(NOON + 3 * HOUR + 5 * MIN))).toEqual([[NOON, 1], [NOON + HOUR, 5], [NOON + 2 * HOUR, 0]]);
  expect(revenue(await collect(NOON + 3 * HOUR + 9 * MIN))).toEqual([]);
  // The server takes nothing older than 30 days.
  const late = revenue(await collect(NOON + 40 * DAY));
  expect(late[0][0]).toBeGreaterThan(NOON + 10 * DAY);
  expect(late.at(-1)[0]).toBe(NOON + 40 * DAY - HOUR);
});

test("a payment that takes days counts once, when it has worked", async () => {
  const [debit, hold, lost] = [charge(NOON - MIN, 700, { status: "pending", captured: false, amount_captured: 0 }), charge(NOON - MIN, 900, { captured: false, amount_captured: 0 }), charge(NOON - MIN, 50, { status: "pending", captured: false, amount_captured: 0 })];
  const { collect, account } = machine({ charges: [debit, hold, lost] });
  const revenue = async (hours: number, minutes = 0) => (await collect(NOON + hours * HOUR + minutes * MIN)).points!.filter((p) => p.key === "stripe.revenue").map((p) => p.value);
  expect(await revenue(0)).toEqual([0]);
  Object.assign(debit, { status: "succeeded", captured: true, amount_captured: 700 });
  Object.assign(lost, { status: "failed" });
  expect(await revenue(0, 5)).toEqual([]); // no full hour yet: it must not get lost
  expect(await revenue(1)).toEqual([7]);
  Object.assign(hold, { captured: true, amount_captured: 600 });
  account.charges = account.charges.filter((c) => c !== lost);
  expect(await revenue(2)).toEqual([6]);
  expect(await revenue(3)).toEqual([0]);
});

const revenueOf = (sent: { points?: { key: string; ts: number; value: number }[] }) => sent.points!.filter((p) => p.key === "stripe.revenue").map((p) => [p.ts, p.value]);

test("a machine that is paired again within the hour counts a payment once", async () => {
  const pending = { status: "pending", captured: false, amount_captured: 0 };
  const [worked, slow] = [charge(NOON - MIN, 700, pending), charge(NOON - MIN, 900, pending)];
  const { collect } = machine({ charges: [worked, slow] });
  await collect(NOON);
  Object.assign(worked, { status: "succeeded", captured: true, amount_captured: 700 });
  expect(revenueOf(await collect(NOON + 5 * MIN, { since: undefined }))).toEqual([[NOON - HOUR, 7]]);
  Object.assign(slow, { status: "succeeded", captured: true, amount_captured: 900 });
  expect(revenueOf(await collect(NOON + HOUR))).toEqual([[NOON, 9]]);
  expect(revenueOf(await collect(NOON + 2 * HOUR))).toEqual([[NOON + HOUR, 0]]);
});

test("a machine that is paired again gets the last full hour in full, also what was counted before", async () => {
  const { collect } = machine({ charges: [charge(NOON - MIN, 700)] });
  expect(revenueOf(await collect(NOON))).toEqual([[NOON - HOUR, 7]]);
  expect(revenueOf(await collect(NOON + MIN, { since: undefined }))).toEqual([[NOON - HOUR, 7]]);
});

test("a payment that shows up after its hour was sent counts once, in the next hour", async () => {
  const { collect, account } = machine({ charges: [charge(NOON - 30 * MIN, 100)] });
  expect(revenueOf(await collect(NOON))).toEqual([[NOON - HOUR, 1]]);
  // The clock of the machine was 30 seconds ahead, so this one came after the run.
  account.charges.push(charge(NOON - 20, 50_000), charge(NOON + MIN, 200));
  expect(revenueOf(await collect(NOON + HOUR))).toEqual([[NOON, 502]]);
  expect(revenueOf(await collect(NOON + 2 * HOUR))).toEqual([[NOON + HOUR, 0]]);
  // Also when runs failed in between.
  account.charges.push(charge(NOON + 2 * HOUR - 10, 300), charge(NOON + 2 * HOUR + MIN, 400));
  expect(revenueOf(await collect(NOON + 4 * HOUR))).toEqual([[NOON + 2 * HOUR, 4], [NOON + 3 * HOUR, 3]]);
});

test("a clock that was ahead for hours and went back counts nothing twice", async () => {
  const { collect, account } = machine({ charges: [charge(NOON - MIN, 100)] });
  await collect(NOON);
  await collect(NOON + 5 * HOUR);
  account.charges.push(charge(NOON + 5 * MIN, 200));
  expect(revenueOf(await collect(NOON + 10 * MIN))).toEqual([]);
  expect(revenueOf(await collect(NOON + HOUR))).toEqual([[NOON, 2]]);
});

test("a redirect is not followed, so the key stays with Stripe", async () => {
  const { collect, answer } = machine();
  const { requests, redirect } = stranger({ id: "acct_other", default_currency: "usd" });
  answer(({ url }) => (url.pathname === "/v1/account" ? redirect() : undefined));
  expect((await problem(collect(NOON))).state).toBe("error");
  expect(requests).toEqual([]);
});

test("a long product name is not cut within an emoji", async () => {
  const name = async (name: string) => doc(await machine({ subs: [sub([itemOf(price(1900))])], products: [{ id: "prod_shop", name }] }).collect(), "stripe.by_product").items[0].name;
  expect(await name(`${"x".repeat(79)}\u{1F680}`)).toBe("x".repeat(79));
  expect(await name(`${"x".repeat(78)}\u{1F680} and more`)).toBe(`${"x".repeat(78)}\u{1F680}`);
  expect(await name("a\0b\ud83dc")).toBe("ab\ufffdc");
});

test("only a restricted key is used, and a full key never leaves the machine", async () => {
  const { collect, calls } = machine();
  for (const STRIPE_KEY of ["sk_live_made_up", "sk_test_made_up", "pk_live_made_up", "nonsense"]) {
    const { state, text } = await problem(collect(NOON, { secrets: { STRIPE_KEY } }));
    expect(state).toBe("permission_needed");
    expect(text).toContain("https://dashboard.stripe.com/apikeys ");
    // The words of Stripe's page, whose only button is called "Create secret key".
    for (const words of ["Create secret key", "custom permissions", "starts with rk_"]) expect(text).toContain(words);
    expect(text).not.toContain(STRIPE_KEY);
  }
  expect(await problem(collect(NOON, { secrets: {} }))).toEqual({ state: "permission_needed", text: expect.stringContaining("vindu secret set STRIPE_KEY") });
  expect(calls).toEqual([]);
  expect(stripe().secrets).toEqual(["STRIPE_KEY"]);
  expect(stripe().onByDefault).toBe(false);
});

test("a refused key and a missing permission", async () => {
  const { collect, answer } = machine();
  const wrong = await problem(collect(NOON, { secrets: { STRIPE_KEY: "rk_live_old" } }));
  expect(wrong.state).toBe("permission_needed");
  expect(wrong.text).not.toContain("rk_live");
  answer(({ url }) => (url.pathname === "/v1/charges" ? Response.json({ error: { message: "The provided key 'rk_live_***up' does not have the required permissions for this endpoint on account 'acct_made_up'. Having the 'rak_charge_read' permission would allow this request to continue." } }, { status: 403 }) : undefined));
  const missing = await problem(collect(NOON));
  expect(missing).toEqual({ state: "permission_needed", text: expect.stringContaining("rak_charge_read") });
  expect(missing.text).not.toMatch(/acct_|rk_live/);
});

test("a rate limit, a broken answer, a failed page and no network are errors, and no number is sent", async () => {
  const subs = Array.from({ length: 150 }, () => sub([itemOf(price(1000), { discounts: [] })]));
  const broken = async (path: string, answerWith: () => Response, later = false) => {
    const { collect, answer } = machine({ subs });
    answer(({ url }) => (url.pathname === path && url.searchParams.has("starting_after") === later ? answerWith() : undefined));
    return (await problem(collect(NOON))).state;
  };
  expect(await broken("/v1/subscriptions", () => Response.json({ error: {} }, { status: 429 }), true)).toBe("error");
  expect(await broken("/v1/subscriptions", () => new Response("oops", { status: 502 }), true)).toBe("error");
  expect(await broken("/v1/subscriptions", () => new Response('{"data":['))).toBe("error");
  expect(await broken("/v1/subscriptions", () => Response.json({ data: [], has_more: true }))).toBe("error");
  expect(await broken("/v1/charges", () => Response.json({ data: [{ id: "ch", created: NOON - 1, status: "succeeded", captured: true, currency: "usd" }], has_more: false }))).toBe("error");
  expect(await broken("/v1/account", () => Response.json({ id: "acct_made_up" }))).toBe("error");
  const { collect, stop } = machine();
  await stop();
  expect(await problem(collect(NOON))).toEqual({ state: "error", text: expect.stringContaining("could not be reached") });
});

test("a key for Stripe's test data is named as such", async () => {
  const sent = await machine().collect(NOON, { secrets: { STRIPE_KEY: "rk_test_made_up" } });
  expect(sent.note).toContain("test data");
});

// --- Revenue per day ---

test("revenue per day has 30 days from the first run, in the time zone of the Stripe account, with the rules of revenue", async () => {
  const midnight = NOON - 7 * HOUR; // in New York
  const { collect, calls } = machine({
    charges: [
      charge(NOON - 5 * MIN, 1900), charge(midnight, 100), charge(midnight - 1, 250), charge(midnight - 29 * DAY, 4000),
      charge(midnight - 29 * DAY - 1, 77_700), // day 31
      charge(NOON - 3 * DAY, 500, { refunded: true }),
      charge(NOON - 3 * DAY, 600, { amount_captured: 450 }),
      charge(NOON - 3 * DAY, 9900, { status: "failed", captured: false, amount_captured: 0 }),
      charge(NOON - 3 * DAY, 9900, { status: "pending", captured: false, amount_captured: 0 }),
      charge(NOON - 3 * DAY, 9900, { captured: false, amount_captured: 0 }),
      charge(NOON + 5 * MIN, 8800), // of an hour that is not over
    ],
  });
  const sent = await collect(NOON + 10 * MIN);
  const { currency, days } = doc(sent, "stripe.by_day");
  expect(currency).toBe("usd");
  expect(days).toHaveLength(30);
  expect([days[0], days[1], days[29]]).toEqual([{ date: "2026-11-24", revenue: 40 }, { date: "2026-11-25", revenue: 0 }, { date: "2026-12-23", revenue: 20 }]);
  expect(revenueByDay(sent)).toEqual({ "2026-11-24": 40, "2026-12-20": 9.5, "2026-12-22": 2.5, "2026-12-23": 20 });
  expect(sent.note).toBeUndefined();
  // What was read once is not read again.
  const before = calls.length;
  const next = await collect(NOON + HOUR);
  expect(revenueByDay(next)["2026-12-23"]).toBe(108);
  expect(calls.slice(before).filter((c) => c.url.pathname === "/v1/charges")).toHaveLength(1);
});

test("revenue per day goes on for days, also over a clock change and after failed runs, and is the sum of the hours", async () => {
  const start = Date.UTC(2026, 9, 31, 12) / 1000; // New York turns the clock back on Nov 1
  const { collect, account, answer } = machine();
  await collect(start);
  const sum: Record<string, number> = {};
  let last: any;
  for (let i = 1; i <= 80; i++) {
    account.charges.push(charge(start + i * HOUR - 7 * MIN, i));
    answer(() => (i % 9 === 0 ? new Response("", { status: 503 }) : undefined));
    if (i % 9 === 0) {
      await problem(collect(start + i * HOUR));
      continue;
    }
    last = await collect(start + i * HOUR);
    for (const [ts, value] of revenueOf(last)) {
      const date = new Date(ts * 1000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
      sum[date] = Number(((sum[date] ?? 0) + value).toFixed(2));
    }
  }
  expect(revenueByDay(last)).toEqual(sum);
  expect(Object.keys(sum)).toEqual(["2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03"]);
  const days = doc(await collect(start + 45 * DAY), "stripe.by_day").days;
  expect([days.length, days[0].date, days[29].date]).toEqual([30, "2026-11-16", "2026-12-15"]);
});

test("revenue per day: a payment that takes days counts once, on the day it has worked, also after a new pairing", async () => {
  const pending = { status: "pending", captured: false, amount_captured: 0 };
  const [debit, second] = [charge(NOON - MIN, 700, pending), charge(NOON - 2 * MIN, 900, pending)];
  const { collect } = machine({ charges: [debit, second, charge(NOON - 2 * DAY, 100)] });
  expect(revenueByDay(await collect(NOON))).toEqual({ "2026-12-21": 1 });
  Object.assign(debit, { status: "succeeded", captured: true, amount_captured: 700 });
  expect(revenueByDay(await collect(NOON + DAY))).toEqual({ "2026-12-21": 1, "2026-12-24": 7 });
  Object.assign(second, { status: "succeeded", captured: true, amount_captured: 900 });
  // Paired again: all days are read again, so the first one is now on the day it was made. The second one counts now.
  const again = await collect(NOON + 2 * DAY, { since: undefined });
  expect(revenueByDay(again)).toEqual({ "2026-12-21": 1, "2026-12-23": 7, "2026-12-25": 9 });
  expect(revenueByDay(await collect(NOON + 2 * DAY + HOUR))).toEqual(revenueByDay(again));
});

test("revenue per day of very many payments: bounded calls per run, only complete days, and a note until all are there", async () => {
  // 30 payments of 1 dollar in each day, so 900: nine pages. Two pages are read per run.
  const charges = Array.from({ length: 900 }, (_, i) => charge(NOON - HOUR - 1 - Math.floor((i * DAY) / 30), 100));
  const { collect, calls } = machine({ charges, pages: 2 });
  const lengths: number[] = [];
  for (let i = 0; i < 5; i++) {
    const before = calls.length;
    const sent = await collect(NOON + i * HOUR);
    const { days } = doc(sent, "stripe.by_day");
    lengths.push(days.length);
    expect(calls.slice(before).filter((c) => c.url.pathname === "/v1/charges").length).toBeLessThanOrEqual(3);
    // Today has the 6 hours since midnight, and every other day is whole.
    expect(days.slice(0, -1).filter((d: any) => d.revenue !== 30 && d.date !== "2026-11-24")).toEqual([]);
    expect(days.at(-1).date).toBe("2026-12-23");
    if (i < 4) expect(sent.note).toContain(`${days.length} of 30 days`);
    else expect(sent.note).toBeUndefined();
  }
  expect(lengths.slice(0, 4).every((n, i) => n < 30 && (!i || n > lengths[i - 1]))).toBe(true);
  expect(lengths[4]).toBe(30);
  // The time limit is another end: one page, then stop.
  const slow = machine({ charges, seconds: 0 });
  await slow.collect(NOON);
  expect(slow.calls.filter((c) => c.url.pathname === "/v1/charges")).toHaveLength(2);
  // A page that fails: the days before it stay, the other numbers are sent, and the next run goes on.
  const { collect: other, answer: fail } = machine({ charges });
  fail(({ url }) => (url.searchParams.has("starting_after") ? Response.json({ error: {} }, { status: 429 }) : undefined));
  const first = await other(NOON);
  expect(doc(first, "stripe.by_day").days).toHaveLength(4);
  expect(points(first)["stripe.active_subscriptions"]).toBe(0);
  fail(() => undefined);
  expect(doc(await other(NOON + HOUR), "stripe.by_day").days).toHaveLength(30);
});

test("revenue per day: no document while not even today is complete", async () => {
  const { collect } = machine({ charges: Array.from({ length: 500 }, (_, i) => charge(NOON - HOUR - 1 - i, 100)), pages: 1 });
  const sent = await collect(NOON);
  expect(doc(sent, "stripe.by_day")).toBeUndefined();
  expect(sent.note).toContain("0 of 30 days");
});

test("revenue per day never mixes two accounts, the test data with real payments, or two time zones", async () => {
  const { collect, account } = machine({ charges: [charge(NOON - 20 * MIN, 100), charge(NOON - 5 * DAY, 200)] });
  expect(revenueByDay(await collect(NOON))).toEqual({ "2026-12-18": 2, "2026-12-23": 1 });
  // The key of another account within the same hour.
  Object.assign(account, { id: "acct_other", charges: [charge(NOON - 10 * MIN, 5000), charge(NOON - 4 * DAY, 6000)] });
  expect(revenueByDay(await collect(NOON + 5 * MIN))).toEqual({ "2026-12-19": 60, "2026-12-23": 50 });
  expect(revenueByDay(await collect(NOON + HOUR))).toEqual({ "2026-12-19": 60, "2026-12-23": 50 });
  Object.assign(account, { charges: [charge(NOON - 3 * DAY, 300)] });
  expect(revenueByDay(await collect(NOON + 2 * HOUR, { secrets: { STRIPE_KEY: "rk_test_made_up" } }))).toEqual({ "2026-12-20": 3 });
  account.timezone = "Asia/Tokyo";
  account.charges = [charge(Date.UTC(2026, 11, 20, 15) / 1000, 300)];
  expect(revenueByDay(await collect(NOON + 3 * HOUR, { secrets: { STRIPE_KEY: "rk_test_made_up" } }))).toEqual({ "2026-12-21": 3 });
});

test("revenue per day: a run that fails after its payments were read counts nothing twice", async () => {
  const debit = charge(NOON - MIN, 5000, { status: "pending", captured: false, amount_captured: 0 });
  const { collect, account, answer } = machine({ charges: [charge(NOON - MIN, 100), debit] });
  await collect(NOON);
  await collect(NOON + HOUR);
  account.charges.push(charge(NOON + HOUR + MIN, 200));
  // It asks for the waiting payment after the list.
  answer(({ url }) => (url.pathname === `/v1/charges/${debit.id}` ? new Response("", { status: 503 }) : undefined));
  await problem(collect(NOON + 2 * HOUR));
  answer(() => undefined);
  expect(revenueByDay(await collect(NOON + 3 * HOUR))).toEqual({ "2026-12-23": 3 });
});

test("revenue per day: another currency is named for as long as it is missing in a day, and without a time zone it is that of the machine", async () => {
  const { collect } = machine({ timezone: undefined, charges: [charge(NOON - 20 * DAY, 100, { currency: "eur" }), charge(NOON - 2 * DAY, 100)] });
  const sent = await collect(NOON);
  const here = new Date((NOON - 2 * DAY) * 1000).toLocaleDateString("en-CA");
  expect(revenueByDay(sent)).toEqual({ [here]: 1 });
  expect(sent.note).toContain("USD");
  expect((await collect(NOON + HOUR)).note).toContain("USD");
});
