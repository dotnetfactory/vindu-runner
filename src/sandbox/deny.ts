// What no collector may read or call, whatever its manifest says (the fixed deny list). Both systems use this one list.
import { readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { plain, realPlace, WHY_PRIVATE, type Where } from "../sources/folders";

/** A * at the end stands for every name that starts so. */
export const DENIED_FOLDERS = [
  "~/.vindu", // the runner's own: tokens, keys and approvals
  "~/Library", "/Library/Keychains", // on a Mac also the browsers, Mail, Messages and the data of other apps
  // Keys and cloud settings
  ...[".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".netrc", ".pgpass", ".my.cnf", ".git-credentials", ".npmrc", ".pypirc", ".password-store", ".1password", ".terraform.d", ".oci", ".fly", ".cloudflared"].map((name) => `~/${name}`),
  ...["gcloud", "gws", "gh", "op", "git", "doctl", "rclone", "stripe", "containers", "heroku", "hcloud"].map((name) => `~/.config/${name}`),
  "~/.local/share/keyrings", "~/.local/share/kwalletd",
  // Browsers and mail on Linux
  "~/.mozilla", "~/.librewolf", "~/.var", "~/snap", ...["mozilla", "google-chrome*", "chromium", "BraveSoftware", "microsoft-edge*", "vivaldi*", "opera*"].map((name) => `~/.config/${name}`),
  "~/.thunderbird", "~/.config/evolution", "~/.local/share/evolution", "~/.cache/evolution", "~/Mail", "~/Maildir", "/var/mail", "/var/spool/mail",
  // Sign-in files of other AI tools
  "~/.claude*", "~/.codex*", "~/.gemini", "~/.cursor", "~/.copilot", "~/.config/github-copilot", "~/.config/opencode", "~/.local/share/opencode",
  // The system
  "/etc", "/proc", "/sys", "/dev", "/run", "/root", "/var/run", "/var/db", "/System/Volumes",
];

const GOOGLE = /(^|\.)(google|gmail|googlemail|googleapis|googleusercontent)\.[a-z]{2,3}(\.[a-z]{2})?$|\.(google|goog|gmail)$/;
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** One exact name, no address made of numbers and no port, and none of Google. */
export const mayCall = (host: string) => HOST.test(host) && !GOOGLE.test(host);

/**
 * Why a collector may not read this folder, or undefined. It follows links, so the answer can change: ask again before
 * each run. The sentence starts after the folder's name.
 */
export function folderProblem(folder: string, where: Where): string | undefined {
  const { home } = where;
  const path = folder.replace(/^~(?=\/|$)/, home).replace(/(?<=.)\/$/, "");
  if (!path.startsWith("/") || resolve(path) !== path || /[\p{C}\p{Zl}\p{Zp}]/u.test(path)) return "is not a whole path. It must start with ~/ or /, without . or .. and without hidden characters.";
  let real;
  try {
    real = realPlace(path, where);
    if (real && !statSync(real).isDirectory()) return "is not a folder.";
  } catch {
    return "is not there.";
  }
  if (!real) return `is not possible: ${WHY_PRIVATE}`;
  const isIn = (inner: string, outer: string) => `${plain(inner)}/`.startsWith(`${plain(outer)}/`.replace("//", "/"));
  const denied = [home, realPath(home)].flatMap((home) => DENIED_FOLDERS.map((name) => name.replace("~", home))).flatMap(named).flatMap((name) => [name, realPath(name)]);
  return denied.some((name) => isIn(real, name) || isIn(name, real)) ? "is a folder that no collector may read, or holds one, or lies inside of one." : undefined;
}

/** The name itself, or for one with a * the start and everything that is there now. */
function named(name: string): string[] {
  if (!name.endsWith("*")) return [name];
  const start = name.slice(0, -1);
  const folder = dirname(start);
  let inside: string[] = [];
  try {
    inside = readdirSync(folder);
  } catch {} // not there
  return [start, ...inside.map((one) => join(folder, one)).filter((path) => plain(path).startsWith(plain(start)))];
}

/** Where a link leads, or the path itself when nothing is there. */
function realPath(path: string) {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}
