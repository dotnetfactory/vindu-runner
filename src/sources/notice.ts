// Once a week a machine that sends personal data says so on its own screen, in case somebody else set it up.
import { DEEP_SOURCES } from "../protocol";
import { isBlocked, type Config, type RunState } from "../state";
import { runProgram } from "./program";

export const NOTICE_SEC = 7 * 86_400;
const PERSONAL = ["calendar", "unread", ...DEEP_SOURCES];

/** What is on and personal, or sends text, such as "calendar, with text". Names only. */
export const personalOn = (config: Config, run: RunState): string[] =>
  Object.entries(config.sources).flatMap(([name, { on, content }]) => (on && (content || PERSONAL.includes(name)) && !isBlocked(name, config, run) ? [`${name}${content ? ", with text" : ""}`] : []));

export const noticeText = (on: string[]) =>
  `This computer sends personal data to a board on vindu:\n\n${on.map((line) => `    ${line}`).join("\n")}\n\nTo see whose board it is and what is on, type "vindu status" in a terminal. "vindu source off" and the name of a source stops it.`;

/** "seen", "no_screen", or "open": still there after a week, or stopped with the runner. */
export type Notify = (text: string, signal: AbortSignal) => Promise<"seen" | "no_screen" | "open">;

export const notifier = ({ platform = process.platform, run = runProgram } = {}): Notify => async (text, signal) => {
  const command =
    platform === "darwin"
      ? ["/usr/bin/osascript", "-e", "on run argv", "-e", 'display dialog (item 1 of argv) with title "vindu" buttons {"OK"} default button 1 with icon note', "-e", "end run", text]
      : ["notify-send", "--urgency=critical", "vindu", text];
  // A dialog waits until somebody comes back to the machine.
  const { ended, code } = await run(command, { limitSec: NOTICE_SEC, signal });
  return ended === "time" ? "open" : code === 0 ? "seen" : "no_screen";
};
