// An approved collector as a source, so the service treats it like every other one: schedule, sending, problems.
import { approvedText, sourceNameOf, type LocalItem } from "./items";
import { LIMITS, splitItem, type Definition } from "./protocol";
import type { Sandbox } from "./sandbox";
import { readOutput } from "./sources/script";
import { SourceProblem, type Source } from "./sources/source";
import type { SourceSettings, State } from "./state";

/** The source and its settings. Both come from what the owner approved, and nothing of them is in config.json. */
export function collectorSource({ id, name, sha256, approvedAt, manifest }: LocalItem, state: State, sandbox: Sandbox): { source: Source; settings: SourceSettings } | undefined {
  if (manifest?.kind !== "collector") return;
  const { everySec, read, hosts, secrets: names, output } = manifest;
  const definitions = output.map(({ key, type, unit }): Definition => ({ key, type, ...(unit && { unit }), ...(everySec <= LIMITS.intervalMaxSec && { intervalSec: everySec }) }));
  const typeOf = new Map(output.map(({ key, type }) => [key, type]));

  const source: Source = {
    name: sourceNameOf(name),
    everySec,
    onByDefault: false,
    usage: `vindu approve ${name}`,
    secrets: names,
    async collect({ secrets, log, signal }) {
      const text = approvedText(state, { id, sha256 });
      if (text === undefined) throw new SourceProblem("unavailable", `Its copy on this machine was changed, so it does not run. Type: vindu approve ${name}`);
      const missing = names.find((secret) => !Object.hasOwn(secrets, secret));
      if (missing) throw new SourceProblem("permission_needed", `A key is missing. Type: vindu secret set ${missing}`);
      const result = await sandbox.run({ code: splitItem(text)!.code, read, hosts, secrets }, signal);
      let data;
      try {
        if (result.ended === "not_started") throw new Error("could not be started in the sandbox");
        // Its error output goes nowhere: an ordinary network error quotes the address with the key in it.
        data = readOutput(result, "", () => {});
      } catch (error) {
        throw new SourceProblem("error", `The collector ${(error as Error).message}.`);
      }
      const points = data.points.filter(({ key }) => typeOf.get(key) === "series");
      const snapshots = data.snapshots.filter(({ key }) => typeOf.get(key) === "latest");
      const dropped = data.points.length + data.snapshots.length - points.length - snapshots.length;
      if (dropped) log(`${name}: ${dropped} ${dropped === 1 ? "value was" : "values were"} dropped, because "output" in its manifest does not list the key with this type.`);
      return { definitions, points, snapshots };
    },
  };
  return { source, settings: { on: true, onSeq: approvedAt, content: false, options: { id, sha256 } } };
}
