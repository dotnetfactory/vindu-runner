// One call to a provider of a business source, within limits.
import type { Fetch } from "../client";
import { SourceProblem } from "./source";

const CALL_SEC = 30;

/** Its status, 200 or a refusal (400, 401, 403, 404), and its JSON. Everything else is thrown. */
export async function callProvider(fetch: Fetch, provider: string, url: string, { signal, ...init }: RequestInit & { signal: AbortSignal }): Promise<{ status: number; body: any }> {
  const failed = (text: string) => new SourceProblem("error", `${provider} ${text} The next try is in an hour.`);
  let response, text;
  try {
    // A redirect could carry the key to somebody else.
    response = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(CALL_SEC * 1000)]) });
    text = await response.text();
  } catch {
    throw failed("could not be reached.");
  }
  const { status } = response;
  if (status === 429) throw failed("got too many calls from this account.");
  if (![200, 400, 401, 403, 404].includes(status)) throw failed("has a problem.");
  try {
    return { status, body: JSON.parse(text) };
  } catch {
    if (status !== 200) return { status, body: undefined };
    throw unexpected(provider);
  }
}

/** What the clock shows there: year, month, day, hour and minute, each with its zeros. */
export function localTime(at: number, timeZone: string, provider: string): Record<string, string> {
  let format;
  try {
    format = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  } catch {
    throw unexpected(provider);
  }
  return Object.fromEntries(format.formatToParts(at * 1000).map(({ type, value }) => [type, value]));
}

/** The dates of the days in a by_day document: 30, oldest first, today last. */
export function last30Days(today: string): string[] {
  return Array.from({ length: 30 }, (_, i) => new Date(Date.parse(today) - (29 - i) * 86_400_000).toISOString().slice(0, 10));
}

export const unexpected = (provider: string) => new SourceProblem("error", `${provider} gave an answer that the runner does not understand. The next try is in an hour.`);
