// How this machine is doing: CPU, memory, disk and services.
import { readFile, statfs } from "node:fs/promises";
import { cpus as systemCpus, homedir, totalmem } from "node:os";
import { type Definition, FIELD_VALUES } from "../protocol";
import { realClock } from "../schedule";
import { runProgram } from "./program";
import { SourceProblem, shorten, type Source } from "./source";

const MAX_SERVICES = 100;
const FIRST_READING_MS = 1_000;
/** In the order they are sent. */
const STATES = FIELD_VALUES["machine.services items[].state"];
type Service = { name: string; state: (typeof STATES)[number] };

const series = (key: string, unit: string, label: string): Definition => ({ key: `machine.${key}`, type: "series", unit, label, intervalSec: 60 });
const definitions: Definition[] = [
  series("cpu_pct", "percent", "CPU"),
  series("mem_pct", "percent", "Memory"),
  series("mem_used_bytes", "bytes", "Memory in use"),
  series("mem_total_bytes", "bytes", "Memory size"),
  series("disk_pct", "percent", "Disk"),
  { key: "machine.services", type: "latest", label: "Services", intervalSec: 60 },
];

export function machine({
  platform = process.platform,
  home = homedir(),
  run = runProgram,
  sleep = realClock.sleep,
  cpus = systemCpus,
  total = totalmem,
  meminfo = () => readFile("/proc/meminfo", "utf8"),
  disk = (): Promise<{ blocks: number; bfree: number; bavail: number }> => statfs(home),
} = {}): Source {
  let last: { busy: number; all: number } | undefined;

  function readCpu() {
    const times = cpus().map((cpu) => cpu.times);
    const all = times.reduce((sum, t) => sum + t.user + t.nice + t.sys + t.idle + t.irq, 0);
    return { all, busy: all - times.reduce((sum, t) => sum + t.idle, 0) };
  }

  async function cpuShare(signal: AbortSignal) {
    if (!last) {
      last = readCpu();
      await sleep(FIRST_READING_MS, signal);
    }
    const before = last;
    last = readCpu();
    if (!(last.all > before.all)) throw new SourceProblem("error", "The system gave no CPU times.");
    return Math.min(1, Math.max(0, (last.busy - before.busy) / (last.all - before.all)));
  }

  async function memory() {
    const text = platform === "darwin" ? (await run(["/usr/bin/vm_stat"])).out : await meminfo();
    const read = (pattern: RegExp) => Number(pattern.exec(text)?.[1]);
    let size, used;
    if (platform === "darwin") {
      // What is not free. Files kept in memory are free for any program that asks. Not the sum of what is used:
      // "Anonymous pages" can be 45 GB too high on a Mac that has run for days.
      const pages = (name: string) => read(new RegExp(`^${name}: +(\\d+)\\.$`, "m"));
      size = total();
      used = size - (pages("Pages free") + pages("File-backed pages") + pages("Pages purgeable")) * read(/page size of (\d+) bytes/);
    } else {
      size = read(/^MemTotal: +(\d+) kB$/m) * 1024;
      used = size - read(/^MemAvailable: +(\d+) kB$/m) * 1024;
    }
    if (!(used >= 0 && size > 0)) throw new SourceProblem("error", "The system described its memory in a way this version does not know.");
    return { size, used };
  }

  /** Undefined when the system has no list of services. */
  async function services(): Promise<Service[] | undefined> {
    const { code, out } = await run(platform === "darwin" ? ["/bin/launchctl", "list"] : ["systemctl", "--user", "list-units", "--type=service", "--all", "--plain", "--no-legend", "--no-pager"]);
    if (code !== 0) return undefined;
    const found = out.split("\n").flatMap(platform === "darwin" ? launchdJob : systemdUnit);
    found.sort((a, b) => STATES.indexOf(a.state) - STATES.indexOf(b.state) || (a.name < b.name ? -1 : 1));
    return found.slice(0, MAX_SERVICES);
  }

  return {
    name: "machine",
    everySec: 60,
    onByDefault: true,
    usage: "vindu source on machine",
    async collect({ now, signal }) {
      const [cpu, { size, used }, { blocks, bfree, bavail }, items] = await Promise.all([cpuShare(signal), memory(), disk(), services()]);
      const values = {
        cpu_pct: percent(cpu),
        mem_pct: percent(used / size),
        mem_used_bytes: used,
        mem_total_bytes: size,
        // As df counts it: what is kept back for the system is not free.
        disk_pct: percent((blocks - bfree) / (blocks - bfree + bavail)),
      };
      return {
        definitions,
        points: Object.entries(values).map(([key, value]) => ({ key: `machine.${key}`, ts: now, value })),
        snapshots: items ? [{ key: "machine.services", ts: now, doc: { items } }] : [],
        note: items ? undefined : `Services are not listed: ${platform === "darwin" ? "launchctl" : "systemd"} gave no answer.`,
      };
    },
  };
}

const percent = (share: number) => Math.round(share * 1000) / 10;

/** "PID, last exit status, label" with tabs. An open app is no service. */
function launchdJob(line: string): Service[] {
  const [pid, status, label] = line.split("\t");
  if (!label || pid === "PID" || /^(com\.apple|application)\./.test(label)) return [];
  return [{ name: shorten(label), state: pid !== "-" ? "running" : status !== "0" ? "failed" : "idle" }];
}

/** "[mark] name.service, load, active, sub, description". The mark stands before a failed unit. */
function systemdUnit(line: string): Service[] {
  const [, name, load, active, sub] = /^\W*(\S+)\.service +(\S+) +(\S+) +(\S+)/.exec(line) ?? [];
  if (!name || load === "not-found") return [];
  const state = active === "failed" || sub === "auto-restart" ? "failed" : sub === "running" || active === "activating" ? "running" : "idle";
  return [{ name: shorten(name), state }];
}
