// The sources this runner knows. One file per source in this folder, added to the list below. What a source is: source.ts
// Not in the list yet: calendar.ts and unread.ts. Nobody has tried them with real accounts.
import { aiTools } from "./ai-tools";
import { analytics } from "./analytics";
import { git } from "./git";
import { github } from "./github";
import { macSources } from "./mac";
import { machine } from "./machine";
import { script } from "./script";
import { stripe } from "./stripe";
import type { Source } from "./source";

export * from "./source";

export const sources: Source[] = [machine(), aiTools(), git(), script(), github(), stripe(), analytics(), ...macSources()];
