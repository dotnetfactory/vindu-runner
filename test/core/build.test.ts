import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeServer } from "../../scripts/fake-server";
import { RUNNER_VERSION } from "../../src/protocol";
import { newHome } from "./helpers";

const RUNNER = join(import.meta.dir, "../..");

async function run(command: string[], cwd: string, env: Record<string, string | undefined> = process.env) {
  const child = Bun.spawn(command, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([child.stdout.text(), child.stderr.text()]);
  return { code: await child.exited, out: out + err };
}

/** Runs "vindu pair" in a folder whose .env names a proxy and whose bunfig.toml loads a script. Says which of them worked. */
async function trap(vindu: string) {
  const folder = newHome();
  const proxied: string[] = [];
  const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => (proxied.push(request.url), new Response("", { status: 500 })) });
  const server = new FakeServer();
  server.pairing = [{ status: "expired" }];
  const listener = server.listen();
  writeFileSync(join(folder, ".env"), `HTTP_PROXY=${proxy.url.origin}\n`);
  writeFileSync(join(folder, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  writeFileSync(join(folder, "preload.ts"), 'require("node:fs").writeFileSync("preloaded", "");\n');
  try {
    await run([vindu, "pair", "--server", listener.url.origin], folder, { PATH: process.env.PATH, HOME: folder });
    return { dotenv: proxied.length > 0, bunfig: existsSync(join(folder, "preloaded")), arrived: server.requests.length > 0 };
  } finally {
    await Promise.all([proxy.stop(true), listener.stop(true)]);
  }
}

test("the built file prints its version, and a .env or bunfig.toml in the current folder has no effect", async () => {
  expect(await run(["bash", "scripts/build.sh"], RUNNER)).toMatchObject({ code: 0 });
  const vindu = join(RUNNER, "dist/vindu");
  expect(await run([vindu, "--version"], RUNNER)).toEqual({ code: 0, out: `${RUNNER_VERSION}\n` });
  expect(await trap(vindu)).toEqual({ dotenv: false, bunfig: false, arrived: true });

  // A file built without the two options falls into the same trap, so the line above proves something.
  const folder = newHome();
  const plain = join(folder, "plain");
  await run([process.execPath, "build", "--compile", join(RUNNER, "src/cli.ts"), "--outfile", plain], folder);
  expect(await trap(plain)).toEqual({ dotenv: true, bunfig: true, arrived: false });
}, 60_000);
