// Mail, Messages, Safari and app usage on a Mac. The runner never reads them: macOS would give every program it starts the
// same access. A second program does, runner-personal, which macOS starts by itself and which only pushes. Here is what the
// runner does with it: the switch, the steps in System Settings, and the state from the file that the other one writes.
import { homedir } from "node:os";
import { join } from "node:path";
import { MAC_SOURCES_SHIPPED } from "../protocol";
import { State } from "../state";
import { runProgram } from "./program";
import { SourceProblem, type Source } from "./source";

/** What to allow, and what the other app keeps there. */
const FOLDERS: Record<string, { app: string; folder: string }> = {
  mail: { app: "Mail", folder: "Library/Mail" },
  messages: { app: "Messages", folder: "Library/Messages" },
  safari: { app: "Safari", folder: "Library/Safari" },
  app_usage: { app: "macOS", folder: "Library/Application Support/Knowledge" },
};
const SETTINGS_PAGE = "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_FilesAndFolders";

const time = (seconds?: number) => (seconds ? new Date(seconds * 1000).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }) : "never");

export function macSources({
  shipped = MAC_SOURCES_SHIPPED,
  platform = process.platform,
  home = homedir(),
  run = runProgram,
  say = (text: string): void => console.log(text),
  /** Waits for the Return key. False when nobody can press it. */
  askReturn = () => process.stdin.isTTY && prompt("Press Return when that is done, or Control-C to do it later.") !== null,
  limitMs = 30_000,
} = {}): Source[] {
  if (platform !== "darwin") return [];
  const state = new State(join(home, ".vindu"));

  return shipped.map((name): Source => {
    const { app, folder } = FOLDERS[name];
    const usage = `vindu source on ${name}`;
    const why = {
      permission_needed: `macOS does not let Vindu Personal read the folder of ${app} yet. For the steps: ${usage}`,
      unavailable: `There is no data of ${app} on this Mac yet.`,
      error: `This version cannot read what ${app} stores here.`,
    };

    const isKnown = (is: string): is is keyof typeof why => Object.hasOwn(why, is);

    /** What the other program found since the source was last turned on. */
    function found() {
      const about = state.personal()[name];
      return about?.onSeq === state.config().sources[name]?.onSeq ? about : undefined;
    }

    /** Has macOS start the other program, and gives the state it then writes. */
    async function look() {
      say("Checking. This can take 20 seconds."); // macOS waits 10 seconds between two starts of one program
      const started = Math.floor(Date.now() / 1000);
      // Twice, because a start does nothing while the program is just ending, and that run looked before the switch was on.
      for (let i = 0; i < 2; i++) {
        if ((await run(["/bin/launchctl", "kickstart", `gui/${process.getuid!()}/day.vindu.personal`])).code !== 0) return "not_started";
        for (const end = Date.now() + limitMs / 2; Date.now() < end; await Bun.sleep(200)) {
          const about = found();
          // Still "on" when the other app was using its data, but then this look read nothing.
          if (about && about.at >= started) return about.state === "on" && about.lastOk !== about.at ? "in_use" : about.state;
        }
      }
      return "no_answer";
    }

    return {
      name,
      everySec: 60,
      onByDefault: false,
      usage,
      hasContent: true,
      async collect() {
        const about = found();
        if (!about) return { note: "Not read yet." };
        if (about.blocked) throw new SourceProblem("off", `Its data was deleted on the board. To send it again: ${usage}`);
        if (about.state !== "on") {
          const is = isKnown(about.state) ? about.state : "error";
          throw new SourceProblem(is, `${why[is]}${about.lastOk ? ` Last read: ${time(about.lastOk)}.` : ""}`);
        }
        return { note: `Last read: ${time(about.lastOk)}.${about.lastOk === about.at ? "" : ` At the last try ${app} was using its data.`}${about.refused ? ` The board refused some data: ${about.refused}` : ""}` };
      },
      async setUp() {
        if (!state.tokensOf(state.config())?.deep) return say("This Mac was connected before vindu could read it. Type `vindu pair` once more.");
        let is = await look();
        if (is === "permission_needed") {
          say(`
macOS keeps the folder of ${app} closed until you allow it for Vindu Personal, the part of vindu that reads it and does nothing
else. In System Settings, Privacy & Security, Files & Folders, which opens now:

  1. Click + under the list of apps, choose VinduPersonal and click Add. If it is on the list already, click its info button.
  2. Click + under the list of folders, press Command-Shift-G, paste this and press Return:
         ${join(home, folder)}
  3. Click Continue, then Allow, and type the password of this Mac.

macOS warns that the app could also change or delete what is in that folder. Vindu Personal opens it for reading only.
To take it back later, switch the folder off in the same place.
`);
          await run(["/usr/bin/open", SETTINGS_PAGE]);
          while (is === "permission_needed") {
            if (!askReturn()) return say(`When that is done, vindu reads it within 15 minutes. To check at once: ${usage}`);
            is = await look();
            if (is === "permission_needed") say(`macOS still refuses. Is ${join(home, folder)} on the list of VinduPersonal, and is it on?`);
          }
        }
        if (is === "on") say("Vindu Personal can read it. It looks every 15 minutes.");
        else if (is === "in_use") say(`It is on, but ${app} was using its data just now. Vindu Personal tries again within 15 minutes. \`vindu status\` shows when it was read.`);
        else if (is === "not_started") say("macOS did not start Vindu Personal. Is it on in System Settings, General, Login Items & Extensions? If it is not there, install vindu again: the command is on the board, under Sources.");
        else say(isKnown(is) ? why[is] : "Vindu Personal has not answered yet. `vindu status` shows what it finds.");
      },
    };
  });
}
