// Google Calendar and Gmail through gws, a command line program for Google Workspace. It holds the sign-in. The runner
// starts it and never opens its folder.
import { dirname } from "node:path";
import type { RunProgram } from "./program";
import { SourceProblem } from "./source";

const AUTH = "https://www.googleapis.com/auth/";
/** One sign-in for both sources, because a second one would replace the first. */
export const SIGN_IN = `gws auth login --scopes ${AUTH}calendar.events.owned.readonly,${AUTH}gmail.labels`;

const APIS = { calendar: "calendar-json.googleapis.com", gmail: "gmail.googleapis.com" };

export const GWS_RELEASES = "https://github.com/googleworkspace/cli/releases";

/** One call that reads, such as ["gmail", "users", "labels", "get"]. Gives its JSON. */
export async function askGoogle(run: RunProgram, gws: string, call: [keyof typeof APIS, ...string[]], params: object, signal: AbortSignal): Promise<any> {
  // From "/", because gws takes settings from a file .env in the folder it is started in.
  const { ended, code, out } = await run([gws, ...call, "--params", JSON.stringify(params)], {
    signal, limitSec: 60, cwd: "/",
    // A gws that is a script needs the program next to it, and the service has only the folders of the system.
    env: { PATH: `${dirname(gws)}:${process.env.PATH}` },
  });
  if (ended === "not_started") throw new SourceProblem("unavailable", `gws is not at ${gws} any more. Type the command that turned this source on again.`);
  if (code === 126 || code === 127) throw new SourceProblem("unavailable", `The service cannot start gws at ${gws}. Install the program from ${GWS_RELEASES} and type the command that turned this source on again.`);
  let body;
  try {
    body = JSON.parse(out);
  } catch {}
  if (code === 0 && body && typeof body === "object") return body;

  const { code: status, reason = "", message = "" } = body?.error ?? {};
  if (reason === "accessNotConfigured") throw new SourceProblem("permission_needed", `An API is off in your Google Cloud project. Turn it on: https://console.cloud.google.com/apis/library/${APIS[call[0]]}`);
  // gws also says 401 when it could not reach Google to renew the sign-in, and 403 can mean too many calls.
  if ((status === 401 || status === 403) && !/limit|quota/i.test(reason) && !/connect|network|dns|timed? ?out|sending request/i.test(message))
    throw new SourceProblem("permission_needed", `Google refused the sign-in of gws, or it lacks a permission. Type: ${SIGN_IN}`);
  throw unexpectedOf("Google");
}

export const unexpectedOf = (provider: string) => new SourceProblem("error", `${provider} could not be reached, or gave an answer that the runner does not understand. The next try is in 5 minutes.`);
