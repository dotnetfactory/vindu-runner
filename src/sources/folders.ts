// The folders that macOS guards. A program that opens one makes a question appear on the screen, or is refused.
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";

/** In the home folder. The board names them too. */
export const PRIVATE_FOLDERS = ["Desktop", "Documents", "Downloads", "Library"];

export const WHY_PRIVATE = "vindu does not read Desktop, Documents, Downloads, Library or other disks, because macOS would stop it there. Use a folder such as ~/src.";

export type Where = { home: string; platform: NodeJS.Platform };

/** The real place of a path, or undefined where macOS guards it. Throws when there is nothing. */
export function realPlace(path: string, { home, platform }: Where): string | undefined {
  if (platform !== "darwin") return realpathSync(path);
  if (isPrivate(path, home)) return undefined; // by its name, before anything looks at it
  const real = realpathSync.native(path);
  return isPrivate(real, home) || statSync(real).dev !== statSync(home).dev ? undefined : real;
}

/** To compare paths: upper and lower case are the same on a Mac, and every path of the user has a second name under /System/Volumes/Data. */
export const plain = (path: string) => path.toLowerCase().replace(/^\/system\/volumes\/data(?=\/|$)/, "");

function isPrivate(path: string, home: string): boolean {
  const guarded = ["/Volumes", ...[home, realpathSync.native(home)].flatMap((h) => PRIVATE_FOLDERS.map((name) => join(h, name)))];
  return guarded.some((folder) => `${plain(path)}/`.startsWith(`${plain(folder)}/`));
}
