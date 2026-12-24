// How many messages in the inbox are unread: Gmail through gws, iCloud Mail with an app-specific password. No subject, no
// sender and no text is read.
import type { Definition } from "../protocol";
import { askAll, chooseAccounts, describeAccounts, usageOf, usesICloud, type Accounts, type Which } from "./accounts";
import { askGoogle, unexpectedOf } from "./gws";
import { connectToMail, countUnread, ICLOUD_SECRET, loginOf } from "./icloud";
import { runProgram } from "./program";
import type { Source } from "./source";

const EVERY_SEC = 300;

/** An account keeps its number, whatever else is on. The ready-made widget knows both. */
const definitions: Definition[] = ["Google 1", "iCloud 1"].map((label, i) => ({ key: `unread.account_${i + 1}`, type: "series", unit: "count", label, intervalSec: EVERY_SEC }));

export function unread({ run = runProgram, which = Bun.which as Which, connect = connectToMail } = {}): Source {
  return {
    name: "unread",
    everySec: EVERY_SEC,
    onByDefault: false,
    usage: usageOf("unread"),
    secrets: [ICLOUD_SECRET],
    needsSecrets: usesICloud,
    options: (args, before) => chooseAccounts("unread", args, before, which),
    describe: describeAccounts,

    async collect({ now, options, secrets, signal }) {
      const { gws, icloud } = options as Accounts;
      const { found, problem } = await askAll([
        gws
          ? askGoogle(run, gws, ["gmail", "users", "labels", "get"], { userId: "me", id: "INBOX", fields: "messagesUnread" }, signal).then(({ messagesUnread }) => {
              if (!Number.isInteger(messagesUnread)) throw unexpectedOf("Google");
              return messagesUnread as number;
            })
          : undefined,
        icloud ? (async () => countUnread(connect, loginOf(icloud, secrets), signal))() : undefined,
      ]);
      return {
        // Both also when one account is off: a shared board hides a widget with a key that it does not know.
        definitions,
        points: found.flatMap((value, i) => (value === undefined ? [] : [{ key: definitions[i].key, ts: now, value }])),
        problem,
      };
    },
  };
}
