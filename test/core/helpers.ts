import { expect, onTestFinished } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Clock } from "../../src/schedule";

/** An empty folder for one test. It is gone afterwards. */
export function newHome() {
  const home = mkdtempSync(join(tmpdir(), "vindu-test-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

/** For "vindu uninstall" on a Mac where a real vindu may run: launchd knows none, and macOS cannot be asked about the login item. */
export function walledOff(...command: string[]) {
  if (process.platform !== "darwin") return command;
  const bin = newHome();
  writeFileSync(join(bin, "launchctl"), "#!/bin/sh\nexit 113\n", { mode: 0o755 });
  const wall = '(version 1) (allow default) (deny mach-lookup) (deny process-exec (literal "/bin/launchctl"))';
  return ["/usr/bin/sandbox-exec", "-p", wall, "/usr/bin/env", `PATH=${bin}:${process.env.PATH}`, ...command];
}

/** Another program that has the lock which install.sh and "vindu uninstall" share. `release` kills it, as a crash would. */
export async function lockHeld(home: string) {
  const child = Bun.spawn(["perl", "-e", 'open L, "<", $ARGV[0]; flock L, 2 or die; $| = 1; print "held"; sleep 100', home], { stdout: "pipe" });
  const release = () => (child.kill("SIGKILL"), child.exited);
  onTestFinished(() => void release());
  expect(new TextDecoder().decode((await child.stdout.getReader().read()).value)).toBe("held");
  return { release };
}

/** A shell command that says if somebody has that lock now. */
export const LOCK_NOW = `perl -e 'open L, "<", $ENV{HOME}; print flock(L, 6) ? "free\n" : "locked\n"'`;

/** Time that moves only when a test says so. */
export class FakeClock implements Clock {
  private waiting: { at: number; done: () => void }[] = [];
  constructor(private time = Date.UTC(2026, 11, 23, 12, 0, 20)) {}

  now = () => this.time;

  sleep = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      const entry = { at: this.time + ms, done: resolve };
      this.waiting.push(entry);
      signal?.addEventListener("abort", () => {
        this.waiting = this.waiting.filter((w) => w !== entry);
        resolve();
      });
    });

  /** Lets every timer that ends in this time fire, in order. */
  async advance(ms: number) {
    const end = this.time + ms;
    await settle();
    for (;;) {
      const next = this.waiting.filter((w) => w.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.waiting = this.waiting.filter((w) => w !== next);
      this.time = Math.max(this.time, next.at);
      next.done();
      await settle();
    }
    this.time = end;
  }

  /** The time changes, timers do not fire: a machine that slept, or a changed clock. */
  jump(ms: number) {
    this.time += ms;
    for (const w of this.waiting) w.at += ms;
  }
}

/** Runs everything that is ready to run. */
export const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * Every folder and file under ~/.vindu with its rights, such as "config.json 600". A runner that works writes run.json
 * under another name first: that file is left out, unless its rights are wrong.
 */
export function modes(home: string) {
  const root = join(home, ".vindu");
  const mode = (path: string) => ((statSync(path, { throwIfNoEntry: false })?.mode ?? 0) & 0o777).toString(8);
  return [`. ${mode(root)}`, ...readdirSync(root, { recursive: true }).map((f) => `${f} ${mode(join(root, String(f)))}`)]
    .filter((line) => !/^run\.json\.\d+ (600|0)$/.test(line))
    .sort();
}
