// Where the code of collectors runs. The rest of the runner knows only this file.
import type { ItemKind } from "../protocol";
import type { Output } from "../sources/program";

/** Whether this version runs items of a kind at all on a system. One that is off here cannot be approved either. */
export const SHIPPED: Record<"darwin" | "linux", Record<ItemKind, boolean>> = {
  darwin: { collector: true, action: true },
  linux: { collector: true, action: true },
};

export const isShipped = (kind: ItemKind) => SHIPPED[process.platform as keyof typeof SHIPPED]?.[kind] ?? false;

/** The folders and hosts as they stand in the manifest. The secrets go into the environment. */
export type Job = { code: string; read: string[]; hosts: string[]; secrets: Record<string, string> };

export type Sandbox = {
  /** There is none in this version, so the help and `vindu status` do not speak of collectors and actions. */
  isMissing?: true;
  /** The self-test, once at each start of the service. Undefined when it passed, else one sentence that says why not and what to do. */
  ready(): Promise<string | undefined>;
  /** Runs the code once, within the limits for a collector. */
  run(job: Job, signal: AbortSignal): Promise<Output>;
};

export const sandbox: Sandbox = {
  isMissing: true,
  ready: async () => "The sandbox for collectors and actions is not built on this system yet.",
  run: async () => ({ ended: "not_started", code: null, out: "", err: "" }),
};
