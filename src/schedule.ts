// When things run. Time is a parameter, so tests need no waiting.

export type Clock = {
  /** Milliseconds since 1970. */
  now(): number;
  /** Ends early, without an error, when the signal says so. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
};

export const realClock: Clock = {
  now: Date.now,
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const end = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", end);
        resolve();
      };
      const timer = setTimeout(end, ms);
      signal?.addEventListener("abort", end);
    }),
};

// Timers stand still while a machine sleeps, so a long wait is cut into steps and the clock is read after each.
const STEP_MS = 5_000;
const JUMP_MS = 30_000;

/**
 * Runs the job at once and then at every whole multiple of the interval by the clock. After sleep or a clock change it
 * runs once at once. Runs that were missed are not made up. The job must not throw.
 */
export async function repeat(everySec: number, clock: Clock, signal: AbortSignal, job: () => Promise<void>): Promise<void> {
  const every = everySec * 1000;
  const slot = (time: number) => Math.floor(time / every) * every;
  while (!signal.aborted) {
    const started = clock.now();
    await job();
    const ended = clock.now();
    const due = ended < started - JUMP_MS ? ended : Math.max(slot(started) + every, slot(ended));
    for (let now = ended; now < due && !signal.aborted; ) {
      const step = Math.min(due - now, STEP_MS);
      await clock.sleep(step, signal);
      const jumped = Math.abs(clock.now() - now - step) > JUMP_MS;
      now = clock.now();
      if (jumped) break;
    }
  }
}
