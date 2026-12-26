// Starts a program and waits for its end, within limits.

/**
 * How it ended: by itself, after `limitSec`, after `limitBytes` of output, over `limitMemory`, or not even started.
 * `code` is null unless it ended by itself with an exit code.
 */
export type Output = { ended: "exit" | "time" | "size" | "memory" | "not_started"; code: number | null; out: string; err: string };
/**
 * `keepEnd`: a longer output does not end the program, only its last part of about `limitBytes` is kept. `limitMemory` is for
 * the program and what it has started together, looked at once a second. `hide` takes the keys out of the error output before it
 * is cut, because nothing finds half a key. `isOurs`: it is vindu itself, which ends what it has started when it is asked to end.
 */
export type Limits = { limitSec?: number; limitBytes?: number; keepEnd?: boolean; limitMemory?: number; env?: Record<string, string | undefined>; cwd?: string; signal?: AbortSignal; hide?: (text: string) => string; isOurs?: boolean };
/** A parameter of each source, so tests can answer instead of a real program. */
export type RunProgram = typeof runProgram;

/** Of the error output, only the end is given, from the start of a line. Until the program ends more is kept, so that a long key is whole. */
export const ERROR_CHARS = 2_000;
const KEPT_CHARS = 100_000;
const TOO_LONG = `(one line of more than ${ERROR_CHARS} characters, left out)`;

/** The process groups that run now. Nothing else would end them when this program ends. */
const groups = new Map<number, NodeJS.Signals>();
process.on("exit", () => groups.forEach((signal, group) => kill(group, signal)));

function kill(group: number, signal: NodeJS.Signals = "SIGKILL") {
  try {
    process.kill(-group, signal);
  } catch {} // already gone
}

/** Bytes. 0 when it cannot be read: a machine that is too busy for this must not end a program that did nothing wrong. */
async function memoryOf(group: number): Promise<number> {
  try {
    const list = Bun.spawn(["ps", "-A", "-o", "pgid=,rss="], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const lines = (await new Response(list.stdout).text()).split("\n").map((line) => line.trim().split(/\s+/).map(Number));
    return lines.reduce((sum, [pgid, kilobytes]) => (pgid === group ? sum + kilobytes * 1024 : sum), 0);
  } catch {
    return 0;
  }
}

export async function runProgram(command: string[], { limitSec = 20, limitBytes = 16 * 1024 * 1024, keepEnd = false, limitMemory, env, cwd, signal, hide = (text) => text, isOurs }: Limits = {}): Promise<Output> {
  let ended: Output["ended"] = "exit";
  let child;
  try {
    // Its own process group, so the programs it starts end with it.
    child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env }, cwd, detached: true });
  } catch {
    return { ended: "not_started", code: null, out: "", err: "" };
  }
  const { pid } = child;
  const last = isOurs ? "SIGTERM" : "SIGKILL";
  groups.set(pid, last);
  const givenUp = Promise.withResolvers<void>();
  const stop = (why: Output["ended"]) => {
    if (ended === "exit") ended = why;
    kill(pid, last);
    // A program that left the group can keep the output open for ever.
    setTimeout(givenUp.resolve, 1_000);
  };
  const timer = setTimeout(stop, limitSec * 1000, "time");
  const watch = limitMemory && setInterval(async () => (await memoryOf(pid)) > limitMemory && stop("memory"), 1_000);
  const abort = () => stop("time");
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort);

  async function read(stream: ReadableStream<Uint8Array>, keep: (chunk: Uint8Array) => void) {
    for await (const chunk of stream) keep(chunk);
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let err = "";
  const decoder = new TextDecoder();
  try {
    const all = Promise.all([
      read(child.stdout, (chunk) => {
        bytes += chunk.length;
        if (bytes > limitBytes && !keepEnd) return stop("size");
        chunks.push(chunk);
        while (keepEnd && bytes - chunks[0].length >= limitBytes) bytes -= chunks.shift()!.length;
      }),
      read(child.stderr, (chunk) => void (err = (err + decoder.decode(chunk, { stream: true })).slice(-KEPT_CHARS))),
      child.exited,
    ]);
    await Promise.race([all, givenUp.promise]);
  } finally {
    kill(pid); // what it has started and left behind
    groups.delete(pid);
    clearTimeout(timer);
    clearInterval(watch);
    signal?.removeEventListener("abort", abort);
  }
  err = hide(err);
  if (err.length > ERROR_CHARS) err = err.slice(-ERROR_CHARS).replace(/^[^\n]*\n?/, "") || TOO_LONG;
  return { ended, code: ended === "exit" ? child.exitCode : null, out: Buffer.concat(chunks).toString(), err };
}
