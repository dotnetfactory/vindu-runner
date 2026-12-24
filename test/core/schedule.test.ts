import { expect, test } from "bun:test";
import { repeat } from "../../src/schedule";
import { FakeClock, settle } from "./helpers";

const MIN = 60_000;
const start = Date.UTC(2026, 11, 23, 12, 0, 20);

/** Starts a job and returns the minutes and seconds at which it ran, such as "0:20". */
function record(everySec: number, job: (clock: FakeClock, run: number) => Promise<void> | void = () => {}) {
  const clock = new FakeClock(start);
  const stop = new AbortController();
  const runs: string[] = [];
  void repeat(everySec, clock, stop.signal, async () => {
    const s = (clock.now() - start) / 1000 + 20;
    runs.push(`${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`);
    await job(clock, runs.length);
  });
  return { clock, stop, runs };
}

test("runs at once, then on whole multiples of the interval by the clock", async () => {
  const a = record(60);
  await a.clock.advance(3 * MIN);
  expect(a.runs).toEqual(["0:20", "1:00", "2:00", "3:00"]);

  const b = record(300);
  await b.clock.advance(11 * MIN);
  expect(b.runs).toEqual(["0:20", "5:00", "10:00"]);
});

test("a run that ends in the next minute does not skip that minute", async () => {
  const { clock, runs } = record(60, (c) => c.sleep(45_000));
  await clock.advance(3 * MIN + 10_000);
  expect(runs).toEqual(["0:20", "1:05", "2:00", "3:00"]);
});

test("runs missed during a long run are not made up", async () => {
  const { clock, runs } = record(60, (c, run) => (run === 1 ? c.sleep(5 * MIN) : undefined));
  await clock.advance(6 * MIN + 30_000);
  expect(runs).toEqual(["0:20", "5:20", "6:00"]);
});

test("after sleep it runs once at once, also in the middle of an interval", async () => {
  const { clock, runs } = record(3600);
  await clock.advance(MIN);
  clock.jump(30 * MIN);
  await clock.advance(5000);
  expect(runs).toHaveLength(2);
  clock.jump(5 * 60 * MIN);
  await clock.advance(5000);
  expect(runs).toHaveLength(3);
  await clock.advance(MIN);
  expect(runs).toHaveLength(3);
});

test("after the clock was set back it runs once at once and goes on from there", async () => {
  const { clock, runs } = record(60);
  await clock.advance(MIN);
  clock.jump(-24 * 60 * MIN);
  await clock.advance(5000);
  expect(runs).toHaveLength(3);
  await clock.advance(MIN);
  expect(runs).toHaveLength(4);
});

test("a clock set back during a run does not make it wait for the old time", async () => {
  const clock = new FakeClock(start);
  const runs: number[] = [];
  void repeat(60, clock, new AbortController().signal, async () => {
    if (runs.push(clock.now()) === 1) clock.jump(-60 * MIN);
  });
  await settle();
  expect(runs).toEqual([start, start - 60 * MIN]);
});

test("stops when told", async () => {
  const { clock, stop, runs } = record(60);
  await clock.advance(MIN);
  stop.abort();
  await settle();
  await clock.advance(10 * MIN);
  expect(runs).toHaveLength(2);
});
