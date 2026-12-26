// The limits of a real program, with harmless commands in a folder that is gone afterwards.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runProgram } from "../../src/sources/program";
import { newHome } from "../core/helpers";

setDefaultTimeout(60_000);

const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const sh = (code: string, limits: Parameters<typeof runProgram>[1]) => runProgram(["/bin/sh", "-c", code], limits);

describe("an action", () => {
  test("runs as it is in its folder and gives its exit code", async () => {
    const cwd = newHome();
    expect(await sh("echo made up > here; echo done; exit 3", { cwd })).toMatchObject({ ended: "exit", code: 3, out: "done\n" });
    expect(readFileSync(join(cwd, "here"), "utf8")).toBe("made up\n");
  });

  test("at its time limit the programs that it has started end too", async () => {
    const cwd = newHome();
    const ended = await sh("sleep 60 & echo $! > child; wait; echo late > late", { cwd, limitSec: 1 });
    expect(ended).toMatchObject({ ended: "time", code: null });
    const child = Number(readFileSync(join(cwd, "child"), "utf8"));
    for (let i = 0; i < 40 && isAlive(child); i++) await Bun.sleep(50);
    expect([isAlive(child), existsSync(join(cwd, "late"))]).toEqual([false, false]);
  });

  test("that ends by itself leaves nothing running that it has started", async () => {
    const { ended, out } = await sh("sleep 60 >/dev/null 2>&1 & echo $!", {});
    expect(ended).toBe("exit");
    for (let i = 0; i < 40 && isAlive(Number(out)); i++) await Bun.sleep(50);
    expect(isAlive(Number(out))).toBe(false);
  });

  test("ends when it and what it has started use too much memory together", async () => {
    // Two programs, each under the limit
    const hold = `"${process.execPath}" -e 'const held = Buffer.alloc(80_000_000, 1); setTimeout(() => held, 30_000)'`;
    const start = Date.now();
    expect(await sh(`${hold} & ${hold} & wait`, { limitMemory: 160_000_000, limitSec: 25 })).toMatchObject({ ended: "memory", code: null });
    expect(Date.now() - start).toBeLessThan(20_000);
    expect(await sh("sleep 2", { limitMemory: 160_000_000 })).toMatchObject({ ended: "exit", code: 0 });
  });

  test("that prints a lot goes on, and the end of its output is kept", async () => {
    const { ended, code, out } = await sh("i=0; while [ $i -lt 20000 ]; do echo line $i; i=$((i+1)); done", { limitBytes: 1_000, keepEnd: true });
    expect([ended, code]).toEqual(["exit", 0]);
    expect(out.endsWith("line 19999\n")).toBe(true);
    expect(out.length).toBeLessThan(200_000);
  });

  test("the error output is kept from the start of a line, so that it never begins with half a key", async () => {
    const lines = (end: string) => sh(`printf 'Bearer %01500d${end}' 0 >&2; printf 'x%01000d\\n' 0 >&2`, {});
    for (const end of ["\\n", "\\r\\n"]) expect((await lines(end)).err).toBe(`x${"0".repeat(1000)}\n`);
    expect((await sh("printf '%03000d' 0 >&2", {})).err).toBe("(one line of more than 2000 characters, left out)");
  });
});
