import { expect, test } from "bun:test";
import { homedir, totalmem, type CpuInfo } from "node:os";
import { machine } from "../../src/sources/machine";
import { doc, madeUp, NOON, points, runner } from "./helpers";

const GB = 1024 ** 3;
const PAGE = 16384;

const cpu = (busy: number, idle: number): CpuInfo => ({ model: "Made-up", speed: 1, times: { user: busy / 2, nice: 0, sys: busy / 2, idle, irq: 0 } });
/** Each call gives the next reading; the last one stays. */
const readings = (...list: [number, number][]) => () => [cpu(...(list.length > 1 ? list.shift()! : list[0]))];

const VM_STAT = `Mach Virtual Memory Statistics: (page size of ${PAGE} bytes)
Pages free:                              1327152.
Pages active:                             200000.
Pages inactive:                           300000.
Pages speculative:                          5000.
Pages throttled:                               0.
Pages wired down:                         100000.
Pages purgeable:                           20000.
"Translation faults":                 5212329564.
File-backed pages:                        400000.
Anonymous pages:                          220000.
Pages stored in compressor:               900000.
Pages occupied by compressor:              50000.
`;
const LAUNCHCTL = `PID\tStatus\tLabel
-\t0\tcom.apple.SafariHistoryServiceAgent
812\t0\tcom.example.backup
-\t78\tcom.example.sync
-\t0\tcom.example.nightly
901\t-9\tcom.example.web
77\t0\tapplication.com.example.editor.12345.67890
`;
const MEMINFO = "MemTotal:       16000000 kB\nMemFree:          500000 kB\nMemAvailable:   12000000 kB\nBuffers:          100000 kB\n";
const UNITS = `backup.service loaded active running A made-up backup
● sync.service loaded failed failed Copies files
× mail.service loaded failed failed Another
nightly.service loaded inactive dead Runs at night
once.service loaded active exited Ran once
loop.service loaded activating auto-restart Starts again and again
gone.service not-found inactive dead gone.service
`;

const disk = async () => ({ blocks: 1000, bfree: 300, bavail: 250 });
const mac = (more = {}) => ({ platform: "darwin" as const, home: "/", total: () => 32 * GB, cpus: readings([100, 100], [150, 250]), sleep: async () => {}, disk, ...madeUp({ "/usr/bin/vm_stat": VM_STAT, "/bin/launchctl list": LAUNCHCTL }), ...more });
const linux = (more = {}) => ({ platform: "linux" as const, home: "/", cpus: readings([100, 100], [150, 250]), sleep: async () => {}, disk, meminfo: async () => MEMINFO, ...madeUp({ "systemctl --user list-units": UNITS }), ...more });

test("names, types and units are those of the data model", async () => {
  const { definitions } = await runner(machine(mac()))(NOON);
  expect(definitions!.map(({ key, type, unit }) => [key, type, unit])).toEqual([
    ["machine.cpu_pct", "series", "percent"],
    ["machine.mem_pct", "series", "percent"],
    ["machine.mem_used_bytes", "series", "bytes"],
    ["machine.mem_total_bytes", "series", "bytes"],
    ["machine.disk_pct", "series", "percent"],
    ["machine.services", "latest", undefined],
  ]);
  expect(definitions!.every((d) => d.intervalSec === 60 && !d.class)).toBe(true);
});

test("CPU is the change between two readings: the first run waits a second, later ones do not", async () => {
  const waits: number[] = [];
  const run = runner(machine(mac({ cpus: readings([100, 100], [150, 250], [240, 260]), sleep: async (ms: number) => void waits.push(ms) })));
  expect(points(await run(NOON))["machine.cpu_pct"]).toBe(25);
  expect(points(await run(NOON + 60))["machine.cpu_pct"]).toBe(90);
  expect(waits).toEqual([1000]);
});

test("CPU stays between 0 and 100 when a busy Mac counts its idle time back a little", async () => {
  const run = runner(machine(mac({ cpus: readings([100, 100], [220, 80], [210, 190]) })));
  expect(points(await run(NOON))["machine.cpu_pct"]).toBe(100);
  expect(points(await run(NOON + 60))["machine.cpu_pct"]).toBe(0);
});

test("macOS: files kept in memory do not count as in use", async () => {
  const result = await runner(machine(mac()))(NOON);
  const used = (220000 - 20000 + 100000 + 50000) * PAGE;
  expect(points(result)).toMatchObject({ "machine.mem_used_bytes": used, "machine.mem_total_bytes": 32 * GB, "machine.mem_pct": Math.round((used / (32 * GB)) * 1000) / 10 });
  expect(result.points!.every((p) => p.ts === NOON)).toBe(true);
});

test("Linux: memory in use is what is not available", async () => {
  expect(points(await runner(machine(linux()))(NOON))).toMatchObject({ "machine.mem_total_bytes": 16_000_000 * 1024, "machine.mem_used_bytes": 4_000_000 * 1024, "machine.mem_pct": 25 });
});

test("disk is what df shows: space kept for the system is not free", async () => {
  expect(points(await runner(machine(linux()))(NOON))["machine.disk_pct"]).toBe(73.7); // 700 of 950
});

test("macOS: the user's own jobs without Apple's and without open apps, failed ones first", async () => {
  expect(doc(await runner(machine(mac()))(NOON), "machine.services")).toEqual({
    items: [
      { name: "com.example.sync", state: "failed" },
      { name: "com.example.backup", state: "running" },
      { name: "com.example.web", state: "running" },
      { name: "com.example.nightly", state: "idle" },
    ],
  });
});

test("Linux: user units, failed ones first, without units that do not exist", async () => {
  expect(doc(await runner(machine(linux()))(NOON), "machine.services")).toEqual({
    items: [
      { name: "loop", state: "failed" },
      { name: "mail", state: "failed" },
      { name: "sync", state: "failed" },
      { name: "backup", state: "running" },
      { name: "nightly", state: "idle" },
      { name: "once", state: "idle" },
    ],
  });
});

test("at most 100 services, and a failed one is never the one left out", async () => {
  const many = Array.from({ length: 150 }, (_, i) => `${i}\t0\tcom.example.a${i}`).join("\n");
  const { items } = doc(await runner(machine(mac(madeUp({ "/usr/bin/vm_stat": VM_STAT, "/bin/launchctl list": `PID\tStatus\tLabel\n${many}\n-\t1\tcom.example.z\n` }))))(NOON), "machine.services");
  expect(items).toHaveLength(100);
  expect(items[0]).toEqual({ name: "com.example.z", state: "failed" });
});

test("a Linux system without systemd sends the rest and says why", async () => {
  const result = await runner(machine(linux(madeUp({}))))(NOON);
  expect(result.snapshots).toEqual([]);
  expect(result.points).toHaveLength(5);
  expect(result.note).toContain("systemd");
});

test("memory in use is right on a Mac that counts too many anonymous pages", async () => {
  const used = async (text: string) => points(await runner(machine(mac(madeUp({ "/usr/bin/vm_stat": text, "/bin/launchctl list": LAUNCHCTL }))))(NOON))["machine.mem_used_bytes"];
  // As seen after four days: 2.8 million more than there are, in these three lines
  const wrong = VM_STAT.replace("  200000.", " 1600000.").replace("  300000.", " 1700000.").replace("  220000.", " 3020000.");
  expect(await used(VM_STAT)).toBe(350_000 * PAGE);
  expect(await used(wrong)).toBe(350_000 * PAGE);
});

test("memory that cannot be read is an error, not a zero", async () => {
  const problem = await runner(machine(mac(madeUp({ "/usr/bin/vm_stat": "something new", "/bin/launchctl list": LAUNCHCTL }))))(NOON).catch((e) => e);
  expect(problem).toMatchObject({ state: "error", message: expect.stringContaining("memory") });
});

test("this machine: every number is there and makes sense", async () => {
  const got = points(await runner(machine({ home: homedir() }))(NOON));
  for (const key of ["machine.cpu_pct", "machine.mem_pct", "machine.disk_pct"]) {
    expect(got[key]).toBeGreaterThanOrEqual(0);
    expect(got[key]).toBeLessThanOrEqual(100);
  }
  expect(Math.abs(got["machine.mem_total_bytes"] - totalmem())).toBeLessThan(GB);
  // Sizes in blocks: all, in use, free. A Mac has several volumes on one disk: df gives the use of one of them, and what is free on the disk.
  const [, all, inUse, free] = Bun.spawnSync(["df", "-Pk", homedir()]).stdout.toString().split("\n")[1].split(/ +/).map(Number);
  const used = process.platform === "darwin" ? all - free : inUse;
  expect(Math.abs(got["machine.disk_pct"] - (100 * used) / (used + free))).toBeLessThanOrEqual(1.5);
});

test("a long service name is not cut within an emoji", async () => {
  const name = `${"x".repeat(79)}\u{1F680}`;
  const services = async (source: Parameters<typeof machine>[0]) => doc(await runner(machine(source))(NOON), "machine.services").items;
  expect(await services(mac(madeUp({ "/usr/bin/vm_stat": VM_STAT, "/bin/launchctl list": `PID\tStatus\tLabel\n7\t0\t${name}\n` })))).toEqual([{ name: "x".repeat(79), state: "running" }]);
  expect(await services(linux(madeUp({ "systemctl --user list-units": `${name}.service loaded active running Made up\n` })))).toEqual([{ name: "x".repeat(79), state: "running" }]);
});
