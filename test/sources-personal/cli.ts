// The real commands with the two sources that are not in the list of src/sources/index.ts yet.
import { main } from "../../src/cli";
import { calendar } from "../../src/sources/calendar";
import { unread } from "../../src/sources/unread";

process.exit(await main(process.argv.slice(2), [calendar(), unread()]));
