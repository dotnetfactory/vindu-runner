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

export const unexpected = (provider: string) => new SourceProblem("error", `${provider} gave an answer that the runner does not understand. The next try is in an hour.`);
