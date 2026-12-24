// The only file that calls vindu, and what the runner does with each kind of answer.
import type { Clock } from "./schedule";

const CALL_SEC = 30;
const LONGEST_WAIT_SEC = 5 * 60;
const UNPAID_WAIT_SEC = 60 * 60;

/** `status` is 0 when no usable answer came. `body` is the parsed JSON, not checked. */
export type Answer = { status: number; body?: any; retryAfter?: number };

/** Only fetch's call itself, so a test can hand in a plain function. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export class Client {
  constructor(
    private server: string,
    private clock: Clock,
    private fetch: Fetch = globalThis.fetch,
  ) {}

  /** Never throws. An ended signal gives status 0. */
  async call(method: string, path: string, options: { token?: string; body?: unknown; signal?: AbortSignal; limitSec?: number } = {}): Promise<Answer> {
    const { token, body, signal, limitSec = CALL_SEC } = options;
    if (signal?.aborted) return { status: 0 };
    const cut = new AbortController();
    const done = new AbortController();
    const abort = () => cut.abort();
    signal?.addEventListener("abort", abort);
    void this.clock.sleep(limitSec * 1000, done.signal).then(abort);
    try {
      const response = await this.fetch(`${this.server}/api/v1${path}`, {
        method,
        headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual", // a followed redirect turns a POST into a GET and could carry the token elsewhere
        signal: cut.signal,
      });
      const { status } = response;
      const text = await response.text();
      // Our server never redirects. This is a hotel or office network in between, so try again later.
      if (status >= 300 && status < 400) return { status: 0 };
      const retryAfter = Number(response.headers.get("retry-after")) || undefined;
      if (status === 204) return { status };
      try {
        return { status, body: JSON.parse(text), retryAfter };
      } catch {
        return status < 300 ? { status: 0 } : { status, retryAfter }; // a page instead of our JSON
      }
    } catch {
      return { status: 0 };
    } finally {
      signal?.removeEventListener("abort", abort);
      done.abort();
    }
  }
}

export const isOk = ({ status }: Answer) => status >= 200 && status < 300;

/** How long to wait after a failed call. One per loop: a good answer to one call says nothing about the other. */
export class Waits {
  private failures = 0;

  constructor(private random: () => number) {}

  reset() {
    this.failures = 0;
  }

  /** Seconds: an hour without a subscription, else 1 second, doubling up to 5 minutes, with random spread. */
  next({ status, retryAfter = 0 }: Answer): number {
    if (status === 402) return UNPAID_WAIT_SEC;
    const full = Math.min(2 ** this.failures++, LONGEST_WAIT_SEC);
    return Math.max(full * (0.5 + this.random() / 2), Math.min(retryAfter, UNPAID_WAIT_SEC));
  }
}

/** What went wrong and what happens next, for the person who types "vindu status". */
export function explain({ status }: Answer): string {
  if (status === 0) return "vindu could not be reached. The runner keeps trying.";
  if (status === 401) return "This machine was removed from the board. Type `vindu pair` to connect it again.";
  if (status === 402) return "The trial or subscription has ended. The runner asks again every hour.";
  if (status === 429) return "vindu asked the runner to slow down. It keeps trying.";
  if (status >= 500) return "vindu has a problem. The runner keeps trying.";
  return "vindu refused a call. Check for a newer version of the runner.";
}
