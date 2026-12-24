import { expect, onTestFinished } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Fetch } from "../../src/client";
import { SourceProblem, type Collected } from "../../src/sources";

export type Call = { method: string; url: URL; headers: Headers; body: any };

/** A provider on this machine: a real server with made-up answers, and a fetch() that reaches it under the provider's own addresses. */
export function provider(origins: string[], answer: (call: Call) => unknown) {
  const calls: Call[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const text = await request.text();
      const form = request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded");
      const call = { method: request.method, url: new URL(url.pathname + url.search, request.headers.get("x-origin")!), headers: request.headers, body: form ? Object.fromEntries(new URLSearchParams(text)) : text && JSON.parse(text) };
      calls.push(call);
      const result = answer(call);
      return result instanceof Response ? result : Response.json(result);
    },
  });
  onTestFinished(() => server.stop(true));
  const fetch: Fetch = (address, init) => {
    const url = new URL(address);
    if (!origins.includes(url.origin)) throw new Error(`a call to ${url.origin}`);
    const headers = new Headers(init.headers);
    headers.set("x-origin", url.origin);
    return globalThis.fetch(new URL(url.pathname + url.search, server.url), { ...init, headers });
  };
  return { fetch, calls, stop: () => server.stop(true) };
}

/** Somebody else, to whom a provider sends the runner on. The method and the body stay with a 307. */
export function stranger(answer: unknown) {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch({ method, url }) {
      requests.push(`${method} ${url}`);
      return Response.json(answer);
    },
  });
  onTestFinished(() => server.stop(true));
  return { requests, redirect: () => Response.redirect(server.url.href, 307) };
}

/** Every call must be named by a permission in docs/permissions.md, and every permission must be used. */
export function expectListed(source: string, calls: Pick<Call, "method" | "url">[]) {
  const file = readFileSync(join(import.meta.dir, "../../docs/permissions.md"), "utf8");
  const part = file.split(/^## /m).find((text) => text.startsWith(`${source}\n`))!;
  const bullets = part.split("\n").filter((line) => line.startsWith("- "));
  const permissions = bullets.map((line) => [...line.matchAll(/`([A-Z]+) (\/[^`]+)`/g)].map(([, method, path]) => ({ method, path: new RegExp(`^${path.replace(/\{\w+\}/g, "[^/]+")}$`) })));
  expect(calls.length).toBeGreaterThan(0);
  const covers = (list: (typeof permissions)[number], { method, url }: Pick<Call, "method" | "url">) => list.some((p) => p.method === method && p.path.test(url.pathname));
  expect(calls.filter((call) => !permissions.some((list) => covers(list, call))).map((c) => `${c.method} ${c.url.pathname}`)).toEqual([]);
  expect(bullets.filter((_, i) => !calls.some((call) => covers(permissions[i], call)))).toEqual([]);
}

export async function problem(run: Promise<Collected>): Promise<{ state: string; text: string }> {
  const error = await run.then(
    () => new Error("it worked"),
    (e) => e,
  );
  if (!(error instanceof SourceProblem)) throw error;
  return { state: error.state, text: error.message };
}
