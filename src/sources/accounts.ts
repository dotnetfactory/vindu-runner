// The accounts of the calendar and unread sources: one of Google, one of iCloud, or both.
import { parseArgs } from "node:util";
import { GWS_RELEASES, SIGN_IN } from "./gws";
import { SourceProblem } from "./source";

export type Accounts = {
  /** The full path of gws */
  gws?: string;
  /** The name of the iCloud account. It stays on this machine. */
  icloud?: string;
};
export const usesICloud = ({ icloud }: Accounts) => !!icloud;
export type Which = (name: string) => string | null;

export const usageOf = (name: string) => `vindu source on ${name} [--google] [--icloud <address>]`;

/** What is typed replaces the earlier choice. Nothing typed keeps it. */
export function chooseAccounts(name: string, args: string[], before: Accounts | undefined, which: Which): Accounts {
  const { values } = parseArgs({ args, options: { google: { type: "boolean" }, icloud: { type: "string" } } });
  const command = `vindu source on ${name}`;
  const google = args.length ? values.google : !!before?.gws;
  const icloud = args.length ? values.icloud : before?.icloud;
  if (!google && icloud === undefined)
    throw new Error(`Name an account, or both together:\n  Google:  ${SIGN_IN}\n           ${command} --google\n  iCloud:  vindu secret set ICLOUD_PASSWORD\n           ${command} --icloud <address>`);
  if (icloud !== undefined && !/^[^\s:]+$/.test(icloud)) throw new Error(`Name the account of iCloud: ${command} --icloud <address>`);
  // The service has a very short search path, so the place of gws is looked up here, where the owner types.
  const gws = google ? which("gws") : undefined;
  if (gws === null) throw new Error(`gws is not installed. Get it from ${GWS_RELEASES}, type ${SIGN_IN}, and then ${command} --google.`);
  return { ...(gws && { gws }), ...(icloud && { icloud }) };
}

export const describeAccounts = ({ gws, icloud }: Accounts) => [gws && `Google, through ${gws}`, icloud && `iCloud, ${icloud}`].filter((line) => !!line) as string[];

/** Waits for every account, so that one that fails does not hold up the other. Its place in `found` is then empty. */
export async function askAll<T>(asked: (Promise<T> | undefined)[]): Promise<{ found: (T | undefined)[]; problem?: SourceProblem }> {
  const all = await Promise.allSettled(asked);
  const problems = all.flatMap((one) => (one.status === "rejected" ? [one.reason] : []));
  const unknown = problems.find((problem) => !(problem instanceof SourceProblem));
  if (unknown) throw unknown;
  return {
    found: all.map((one) => (one.status === "fulfilled" ? one.value : undefined)),
    problem: problems.length ? new SourceProblem(problems[0].state, problems.map(({ message }) => message).join(" ")) : undefined,
  };
}
