// A small vindu server for tests, after "Runner", "Pairing" and "Intake" of the API contract. It keeps everything in memory.
// In a test: new FakeServer(), then fetch() directly or listen(). As a program: bun scripts/fake-server.ts <port> [log file]
// As a program it confirms each pairing by itself and writes one JSON line per request, to the log file or the screen.
import { appendFileSync } from "node:fs";
import { LIMITS, maySend, sourceOf, TOKEN_PREFIXES, type Command, type Item, type ItemDecisionRequest, type KnownBoard, type KnownKey, type MakeAddRequest, type MakeAddResponse, type MakeBoardRequest, type MakeBoardResponse, type MakeNewRequest, type MakeNewResponse, type MakeRequest, type MakeResponse, type NextRequest, type PushRequest, type PushResponse, type ResultRequest, type Sender } from "../src/protocol";
import { realClock, type Clock } from "../src/schedule";

export const FAKE = {
  deviceId: "device-1",
  accountId: "account-1",
  name: "studio",
  email: "owner@example.com",
  main: TOKEN_PREFIXES.device + "m".repeat(43),
  deep: TOKEN_PREFIXES.device + "d".repeat(43),
  secret: TOKEN_PREFIXES.pairing + "p".repeat(43),
};

export type Recorded = { at: number; method: string; path: string; query: string; token: string | null; body: any };
type Reply = { status: number; body?: unknown; headers?: Record<string, string>; times: number };

export class FakeServer {
  readonly requests: Recorded[] = [];
  /** Answers of pair/status, in order. The last one stays. */
  pairing: unknown[] = [
    { status: "pending" },
    { status: "confirmed", deviceId: FAKE.deviceId, name: FAKE.name, email: FAKE.email, accountId: FAKE.accountId, tokens: { main: FAKE.main, deep: FAKE.deep } },
  ];
  expiresInSec = 600;
  /** Those that wait or are approved. A test puts them in. */
  items: Item[] = [];
  keys: KnownKey[] = [];
  boards: KnownBoard[] = [{ id: "board-1", name: "Home", widgets: 0 }];
  /** The folders of this machine, by code without its dash. A test deletes one, as the customer does who removes its widget. */
  readonly makes = new Map<string, { boardId: string; title?: string } & Pick<MakeResponse, "added">>();
  private commands: Command[] = [];
  /** The ids of the commands that may not start any more. */
  private started = new Set<string>();
  onRequest?: (request: Recorded) => unknown;
  private replies = new Map<string, Reply>();
  private known = new Set<string>();
  private stored = new Set<string>();
  /** As last reported to runner/next. */
  private onSeq: Record<string, number> = {};
  /** Per deleted source: a push needs a higher onSeq. */
  private blocked: Record<string, number> = {};
  private endOpenCall?: () => void;

  constructor(private clock: Clock = realClock) {}

  /** The next `times` calls of this path get this answer instead of the normal one. */
  reply(path: string, status: number, body?: unknown, times = Infinity, headers?: Record<string, string>) {
    this.replies.set(path, { status, body, times, headers });
  }

  /** The normal answers again. */
  recover() {
    this.replies.clear();
  }

  /** Hands out one command, at most once. */
  send(command: Command) {
    this.commands.push(command);
    this.endOpenCall?.();
  }

  to(path: string) {
    return this.requests.filter((r) => r.path === path);
  }

  listen(port = 0) {
    return Bun.serve({ port, hostname: "127.0.0.1", idleTimeout: 60, fetch: (request) => this.fetch(request) });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace("/api/v1", "");
    const text = await request.text();
    const token = request.headers.get("authorization")?.replace("Bearer ", "") ?? null;
    const recorded: Recorded = { at: Math.floor(this.clock.now() / 1000), method: request.method, path, query: url.search, token, body: text ? JSON.parse(text) : undefined };
    this.requests.push(recorded);
    await this.onRequest?.(recorded);

    const reply = this.replies.get(path);
    if (reply && reply.times-- > 0) return Response.json(reply.body ?? { error: "Set by the test", code: reply.status === 401 ? "not_signed_in" : "test" }, { status: reply.status, headers: reply.headers });

    if (path === "/pair") return Response.json({ userCode: "K7QM-42XD", secret: FAKE.secret, url: "https://www.vindu.day/link", expiresInSec: this.expiresInSec });
    if (path === "/pair/status") return Response.json(this.pairing.length > 1 ? this.pairing.shift() : this.pairing[0]);
    if (token !== FAKE.main && token !== FAKE.deep) return error(401, "not_signed_in");
    const sender = token === FAKE.main ? "main" : "deep";
    if (path === "/push") return this.push(recorded.body, Buffer.byteLength(text), sender);
    if (sender === "deep") return error(403, "not_allowed");
    if (path === "/runner/next") return this.next(recorded.body);
    if (path === "/runner/result") return this.result(recorded.body);
    if (path === "/runner/make") return this.look(recorded.body);
    if (path === "/runner/make/new") return this.newMake(recorded.body);
    if (path === "/runner/make/add") return this.add(recorded.body);
    if (path === "/runner/make/board") return this.board(recorded.body);
    if (path === "/runner/items") return Response.json(this.items);
    if (request.method === "POST" && path.startsWith("/runner/items/")) return this.decide(path.split("/")[3], recorded.body);
    if (request.method === "DELETE" && path.startsWith(`/sources/${FAKE.name}/`)) return this.remove(path.split("/")[3], Number(url.searchParams.get("onSeq")));
    return error(404, "not_found");
  }

  private push(body: PushRequest, bytes: number, sender: Sender): Response {
    const { definitions = [], points = [], snapshots = [] } = body;
    if (bytes > LIMITS.pushBytes) return error(413, "too_large");
    if (points.length > LIMITS.pushPoints || definitions.length > LIMITS.pushDefinitions) return error(400, "bad_request");
    const answer: PushResponse = { accepted: 0, skipped: 0, refused: [] };
    const refused = new Map<string, PushResponse["refused"][number]>();
    const isOff = (key: string) => sourceOf(key) in this.blocked && !(body.sources?.[sourceOf(key)]! > this.blocked[sourceOf(key)]);
    for (const { key } of definitions) if (!isOff(key) && maySend(sender, sourceOf(key))) this.known.add(key);
    for (const { key, ts } of [...definitions.map((d) => ({ key: d.key, ts: null })), ...points, ...snapshots]) {
      if (!maySend(sender, sourceOf(key))) refused.set(key, { key, reason: "not_allowed" });
      else if (isOff(key)) refused.set(key, { key, reason: "source_off" });
      else if (!this.known.has(key)) refused.set(key, { key, reason: "unknown_key" });
      else if (ts === null) continue;
      else if (this.stored.has(`${key} ${ts}`)) answer.skipped++;
      else {
        this.stored.add(`${key} ${ts}`);
        answer.accepted++;
      }
    }
    return Response.json({ ...answer, refused: [...refused.values()] });
  }

  private async next(body: NextRequest): Promise<Response> {
    for (const { name, onSeq } of body.sources) this.onSeq[name] = onSeq;
    for (const { id, sha256, state } of body.items) if (state === "removed") this.items = this.items.filter((item) => item.id !== id || item.sha256 !== sha256);
    this.endOpenCall?.();
    const ended = new AbortController();
    const end = (this.endOpenCall = () => ended.abort());
    if (!this.commands.length) await this.clock.sleep(LIMITS.longPollSec * 1000, ended.signal);
    // A newer call takes the commands
    return this.commands.length && this.endOpenCall === end ? Response.json({ commands: this.commands.splice(0) }) : new Response(null, { status: 204 });
  }

  /** Says yes to the first `started` of a command. It has no clock for the 5 seconds: a test sets the answer. */
  private result({ commandId, status }: ResultRequest): Response {
    if (status === "started" && this.started.has(commandId)) return error(409, "expired");
    this.started.add(commandId);
    return new Response(null, { status: 204 });
  }

  private look({ code, brief }: MakeRequest): Response {
    const make = code === undefined ? undefined : this.makes.get(bare(code));
    if (code !== undefined && !make) return error(404, "not_found");
    return Response.json({ machine: FAKE.name, keys: brief ? [] : this.keys, boards: brief && code !== undefined ? [] : this.boards, boardId: make?.boardId, added: make?.added } satisfies MakeResponse);
  }

  /** The codes are AAAA-2222, AAAA-2223 and so on to AAAA-222Z, with the characters that a real one has */
  private newMake({ boardId }: MakeNewRequest): Response {
    if (!this.boards.some(({ id }) => id === boardId)) return error(404, "not_found");
    const code = `AAAA-222${"23456789ABCDEFGHJKLMNPQRSTUVWXYZ"[this.to("/runner/make/new").length - 1]}`;
    this.makes.set(bare(code), { boardId });
    return Response.json({ code } satisfies MakeNewResponse, { status: 201 });
  }

  private add({ code, widget: { title, w, h }, script }: MakeAddRequest): Response {
    const make = this.makes.get(bare(code));
    if (!make) return error(404, "not_found");
    const isNew = !make.added;
    const board = this.boards.find(({ id }) => id === make.boardId)!;
    if (isNew) board.widgets++;
    make.title ??= title;
    make.added = { w: make.added?.w ?? w, h: make.added?.h ?? h, script };
    return Response.json({ board: { id: board.id, name: board.name }, title: make.title, isNew } satisfies MakeAddResponse);
  }

  private board({ name }: MakeBoardRequest): Response {
    const there = this.boards.find((board) => board.name.toLowerCase() === name.trim().toLowerCase());
    const board = there ?? { id: `board-${this.boards.length + 1}`, name: name.trim(), widgets: 0 };
    if (!there) this.boards.push(board);
    return Response.json({ board } satisfies MakeBoardResponse, { status: there ? 200 : 201 });
  }

  private decide(id: string, { sha256, state }: ItemDecisionRequest): Response {
    const item = this.items.find((item) => item.id === id);
    if (!item) return error(404, "not_found");
    if (item.sha256 !== sha256) return error(409, "changed");
    if (state === "approved") item.state = state;
    else this.items.splice(this.items.indexOf(item), 1);
    return new Response(null, { status: 204 });
  }

  /** `seen` is the onSeq the caller knows, 0 when it names none. */
  private remove(source: string, seen: number): Response {
    if (seen < (this.onSeq[source] ?? 0)) return error(409, "changed");
    this.blocked[source] = Math.max(Math.floor(this.clock.now() / 1000), this.onSeq[source] ?? 0);
    const keys = [...this.known].filter((key) => sourceOf(key) === source);
    for (const key of keys) this.known.delete(key);
    return Response.json({ deletedKeys: keys.length, blocked: true });
  }

  /** The server forgets its keys, as if the source was deleted and turned on again. */
  forgetKeys() {
    this.known.clear();
  }
}

const bare = (code: string) => code.toUpperCase().replace("-", "");

const error = (status: number, code: string) => Response.json({ error: "Refused by the fake server", code }, { status });

if (import.meta.main) {
  const [port, log] = process.argv.slice(2);
  if (!port || Number.isNaN(Number(port))) {
    console.error("usage: bun scripts/fake-server.ts <port, or 0 for a free one> [log file]");
    process.exit(2);
  }
  const server = new FakeServer();
  server.onRequest = ({ token: _, ...request }) => {
    const line = JSON.stringify(request);
    if (log) appendFileSync(log, line + "\n");
    else console.log(line);
  };
  console.log(`fake server on ${server.listen(Number(port)).url}`);
}
