import { expect, test } from "bun:test";
import { LIMITS, type Definition, type Point } from "../../src/protocol";
import { Queue } from "../../src/queue";

const HOUR = 3_600_000;
const definition = (key: string): Definition => ({ key, type: "series" });
const point = (key: string, ts: number): Point => ({ key, ts, value: 1 });
const none = () => false;
const onSeq = { a: 1_797_990_001, git: 1_797_990_002, machine: 1_797_990_003, script: 1_797_990_004 };
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

test("nothing to send is null", () => {
  expect(new Queue().take(0, onSeq)).toBeNull();
});

test("a definition goes once, points stay until they were sent", () => {
  const queue = new Queue();
  queue.add({ definitions: [definition("machine.cpu_pct")], points: [point("machine.cpu_pct", 60)] }, 0);
  const batch = queue.take(0, onSeq)!;
  expect(batch).toEqual({ definitions: [definition("machine.cpu_pct")], points: [point("machine.cpu_pct", 60)], snapshots: [], sources: { machine: onSeq.machine } });
  expect(queue.take(0, onSeq)).toEqual(batch); // the answer was lost: the same timestamps again
  queue.sent(batch, none);
  expect(queue.take(0, onSeq)).toBeNull();

  queue.add({ definitions: [definition("machine.cpu_pct")], points: [point("machine.cpu_pct", 120)] }, 0);
  expect(queue.take(0, onSeq)!.definitions).toEqual([]);
});

test("a changed definition goes again", () => {
  const queue = new Queue();
  queue.add({ definitions: [definition("git.repo_1.commits")] }, 0);
  queue.sent(queue.take(0, onSeq)!, none);
  queue.add({ definitions: [{ ...definition("git.repo_1.commits"), label: "Shop" }] }, 0);
  expect(queue.take(0, onSeq)!.definitions).toHaveLength(1);
});

test("one point per key and minute: the first one counts", () => {
  const queue = new Queue();
  queue.add({ points: [point("a.b", 60), { ...point("a.b", 60), value: 9 }, point("a.c", 60)] }, 0);
  expect(queue.take(0, onSeq)!.points).toEqual([point("a.b", 60), point("a.c", 60)]);
});

test("more than 500 points go in more pushes, oldest first", () => {
  const queue = new Queue();
  queue.add({ points: Array.from({ length: 1100 }, (_, i) => point("a.b", i * 60)) }, 0);
  const sizes: number[] = [];
  const sent: number[] = [];
  for (let batch = queue.take(0, onSeq); batch; batch = queue.take(0, onSeq)) {
    sizes.push(batch.points.length);
    sent.push(...batch.points.map((p) => p.ts / 60));
    queue.sent(batch, none);
  }
  expect(sizes).toEqual([500, 500, 100]);
  expect(sent).toEqual(Array.from({ length: 1100 }, (_, i) => i));
});

test("a push stays under 256 KB, counted in bytes, and definitions go before the points that need them", () => {
  const queue = new Queue();
  const keys = Array.from({ length: 600 }, (_, i) => `script.shop.key_${i}`);
  queue.add({ definitions: keys.map((key) => ({ ...definition(key), label: "é".repeat(80) })), points: keys.map((key) => point(key, 60)) }, 0);
  queue.add({ snapshots: Array.from({ length: 9 }, (_, i) => ({ key: `script.shop.doc_${i}`, ts: 60, doc: { text: "é".repeat(30_000) } })) }, 0);
  const defined = new Set<string>();
  let points = 0;
  let snapshots = 0;
  for (let batch = queue.take(0, onSeq); batch; batch = queue.take(0, onSeq)) {
    expect(bytes(batch)).toBeLessThanOrEqual(LIMITS.pushBytes);
    expect(batch.definitions.length).toBeLessThanOrEqual(LIMITS.pushDefinitions);
    for (const { key } of batch.definitions) defined.add(key);
    for (const { key } of batch.points) expect(defined.has(key)).toBe(true);
    points += batch.points.length;
    snapshots += batch.snapshots.length;
    queue.sent(batch, none);
  }
  expect([defined.size, points, snapshots]).toEqual([600, 600, 9]);
});

test("a document that fits in no push is dropped and does not block the rest", () => {
  const queue = new Queue();
  queue.add({ snapshots: [{ key: "a.big", ts: 60, doc: { text: "x".repeat(LIMITS.pushBytes) } }, { key: "a.small", ts: 60, doc: {} }] }, 0);
  expect(queue.take(0, onSeq)!.snapshots.map((s) => s.key)).toEqual(["a.small"]);
});

test("a document of about the largest size does not hold up the rest", () => {
  const onSeq = { a: 1_797_990_001 };
  const empty = bytes({ definitions: [], points: [], snapshots: [{ key: "a.big", ts: 60, doc: { text: "" } }], sources: onSeq });
  for (const extra of [-2, -1, 0, 1]) {
    const queue = new Queue();
    queue.add({ snapshots: [{ key: "a.big", ts: 60, doc: { text: "x".repeat(LIMITS.pushBytes - empty + extra) } }, { key: "a.small", ts: 60, doc: {} }] }, 0);
    const sent: string[] = [];
    for (let batch = queue.take(0, onSeq); batch; batch = queue.take(0, onSeq)) {
      sent.push(...batch.snapshots.map((s) => s.key));
      queue.sent(batch, none);
    }
    expect([extra, sent]).toEqual([extra, extra < 0 ? ["a.big", "a.small"] : ["a.small"]]);
  }
});

test("a definition that fits in no push is dropped with its points and does not block the rest", () => {
  const queue = new Queue();
  const big = { ...definition("script.big"), label: "x".repeat(300_000) };
  queue.add({ definitions: [big, definition("machine.x")], points: [point("script.big", 60), point("machine.x", 60)] }, 0);
  expect(queue.take(0, onSeq)).toEqual({ definitions: [definition("machine.x")], points: [point("machine.x", 60)], snapshots: [], sources: { machine: onSeq.machine } });
});

test("a definition that changes while the older one is on its way goes again", () => {
  const queue = new Queue();
  queue.add({ definitions: [definition("a.b")] }, 0);
  const batch = queue.take(0, onSeq)!;
  queue.add({ definitions: [{ ...definition("a.b"), class: "content" }] }, 0);
  queue.sent(batch, none);
  expect(queue.take(0, onSeq)?.definitions).toEqual([{ ...definition("a.b"), class: "content" }]);
});

test("a newer document replaces an unsent one, also while the older one is on its way", () => {
  const queue = new Queue();
  const doc = (n: number) => ({ key: "a.doc", ts: n * 60, doc: { n } });
  queue.add({ snapshots: [doc(1)] }, 0);
  queue.add({ snapshots: [doc(2)] }, 0);
  const batch = queue.take(0, onSeq)!;
  expect(batch.snapshots).toEqual([doc(2)]);
  queue.add({ snapshots: [doc(3)] }, 0);
  queue.sent(batch, none);
  expect(queue.take(0, onSeq)!.snapshots).toEqual([doc(3)]);
});

test("unsent points live for 6 hours", () => {
  const queue = new Queue();
  queue.add({ points: [point("a.b", 60)] }, 0);
  queue.add({ points: [point("a.b", 120)] }, HOUR);
  expect(queue.take(6 * HOUR, onSeq)!.points).toHaveLength(2);
  expect(queue.take(6 * HOUR + 1, onSeq)!.points).toEqual([point("a.b", 120)]);
});

test("points of an unknown key are kept, and its definition goes again", () => {
  const queue = new Queue();
  queue.add({ definitions: [definition("a.b"), definition("a.c")] }, 0);
  queue.sent(queue.take(0, onSeq)!, none);
  queue.add({ points: [point("a.b", 60), point("a.c", 60)] }, 0);
  queue.sent(queue.take(0, onSeq)!, (key) => key === "a.b");
  expect(queue.take(0, onSeq)).toEqual({ definitions: [definition("a.b")], points: [point("a.b", 60)], snapshots: [], sources: { a: onSeq.a } });
  expect(queue.defined("a.b")).toBe(true);
  expect(queue.defined("a.x")).toBe(false);
});

test("a push names onSeq of each source in it, and of no other", () => {
  const queue = new Queue();
  queue.add({ definitions: [definition("git.x")], points: [point("a.b", 60)], snapshots: [{ key: "script.y", ts: 60, doc: {} }] }, 0);
  expect(queue.take(0, onSeq)!.sources).toEqual({ a: onSeq.a, git: onSeq.git, script: onSeq.script });
});

// Turned on again while a push is on its way: the source collects the same minute once more.
test("a point that was dropped and collected again while the older one was on its way is kept", () => {
  const queue = new Queue();
  queue.add({ points: [point("a.b", 60)] }, 0);
  const batch = queue.take(0, onSeq)!;
  queue.drop(() => true);
  queue.add({ points: [{ ...point("a.b", 60), value: 2 }] }, 0);
  queue.sent(batch, none);
  expect(queue.take(0, onSeq)?.points).toEqual([{ ...point("a.b", 60), value: 2 }]);
});

test("a dropped source is gone", () => {
  const queue = new Queue();
  queue.add({ definitions: [definition("git.x"), definition("a.b")], points: [point("git.x", 60), point("a.b", 60)] }, 0);
  queue.drop((key) => key === "git.x");
  const batch = queue.take(0, onSeq)!;
  expect([batch.definitions, batch.points]).toEqual([[definition("a.b")], [point("a.b", 60)]]);
});
