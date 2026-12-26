// One click on the board, run here once or never (API contract, "Actions"). The command is the text that was approved on this
// machine. Nothing of what the server sends gets into it: a command only names an item, and is dropped or refused when that
// is not exactly what is here.
import { homedir } from "node:os";
import { isOk, Waits, type Client } from "./client";
import { approvedText, readItems, visible } from "./items";
import { LIMITS, splitItem, type Command, type ResultRequest } from "./protocol";
import type { Clock } from "./schedule";
import type { Output, RunProgram } from "./sources/program";
import type { State } from "./state";

/** Of the output of one run, so much of its end goes to the local log. */
const LOG_BYTES = 16 * 1024;

type Parts = { state: State; account: string; client: Client; token: string; clock: Clock; random: () => number; program: RunProgram; log: (text: string) => void; signal: AbortSignal };

/** `isReady`: the check of the sandbox has passed, so items may run here. */
export async function runAction({ id: commandId, itemId, sha256 }: Pick<Command, "id" | "itemId" | "sha256">, isReady: boolean, { state, account, client, token, clock, random, program, log, signal }: Parts): Promise<void> {
  const post = (body: Omit<ResultRequest, "commandId">, limitSec?: number) => client.call("POST", "/runner/result", { token, body: { commandId, ...body } satisfies ResultRequest, signal, limitSec });

  /** Until the server has it, or does not want it. */
  async function tell(result: Omit<ResultRequest, "commandId">) {
    const waits = new Waits(random);
    while (!signal.aborted) {
      const answer = await post(result);
      if (isOk(answer) || (answer.status >= 400 && answer.status < 500 && answer.status !== 429)) return;
      await clock.sleep(waits.next(answer) * 1000, signal);
    }
  }

  // The hash is worked out again here, and what runs is the text that it was worked out from.
  const find = () => readItems(state, account).find((item) => item.id === itemId && item.sha256 === sha256);
  const textOf = (item: ReturnType<typeof find>) => (isReady && item?.kind === "action" && item.state === "approved" ? approvedText(state, item) : undefined);
  const item = find();
  const text = textOf(item);
  if (!item || text === undefined) {
    log("The board asked for an action that is not approved here in this form, or items are off. Nothing ran.");
    return tell({ status: "refused", errorClass: isReady ? "changed" : "not_ready" });
  }
  const { name } = item;

  // This clock goes on while the machine sleeps, timers do not. So it decides, and the limit of the call is not enough.
  const asked = clock.now();
  const { status } = await post({ status: "started" }, LIMITS.runActionLifetimeSec);
  if (signal.aborted) return;
  if (status === 409) return log(`${name}: this click is too old or has started already. Nothing ran.`);
  const waited = clock.now() - asked;
  if (status !== 204 || waited < 0 || waited >= LIMITS.runActionLifetimeSec * 1000) {
    log(`${name}: the answer of the board came too late. Nothing ran.`);
    return tell({ status: "refused", errorClass: "late" });
  }
  // It can have been removed here while the board was asked
  if (textOf(find()) !== text) {
    log(`${name}: it was changed or removed meanwhile. Nothing ran.`);
    return tell({ status: "refused", errorClass: "changed" });
  }

  const started = clock.now();
  const output = await program(["/bin/sh", "-c", splitItem(text)!.code], {
    cwd: homedir(), limitSec: LIMITS.actionRunSec, limitMemory: LIMITS.actionMemoryBytes, limitBytes: LOG_BYTES, keepEnd: true, signal,
  });
  if (signal.aborted) return; // it was ended together with the service
  const result = resultOf(output);
  const durationMs = Math.max(0, clock.now() - started);
  log([`${name}: ${[result.status, result.errorClass, result.exitCode !== undefined && `exit code ${result.exitCode}`].filter(Boolean).join(", ")}, after ${Math.round(durationMs / 1000)} s`, visible(output.out).trimEnd(), visible(output.err).trimEnd()].filter(Boolean).join("\n"));
  return tell({ ...result, durationMs });
}

function resultOf({ ended, code }: Output): Pick<ResultRequest, "status" | "exitCode" | "errorClass"> {
  if (ended === "time") return { status: "timeout" };
  if (ended !== "exit") return { status: "failed", errorClass: ended };
  return code === null ? { status: "failed", errorClass: "signal" } : { status: code === 0 ? "ok" : "failed", exitCode: code };
}
