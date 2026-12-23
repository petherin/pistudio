// Packs Studio as npm would, installs it elsewhere and runs it. Needs no network beyond the npm registry.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";

import { dataDir } from "../lib/data-dir.mjs";

const ROOT = path.join(import.meta.dirname, "..");

test("a clone saves beside its code, an installed copy saves in the home folder", () => {
  assert.equal(dataDir("/code/pistudio", "/home/me"), "/code/pistudio");
  assert.equal(dataDir("/cache/_npx/1a/node_modules/pistudio", "/home/me"), path.join("/home/me", ".pistudio"));
});

test("the published package runs, and leaves nothing inside its own folder", { skip: process.platform === "win32" && "uses a shell-script Pi" }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pistudio-pack-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const npm = (args, cwd) => execFileSync("npm", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  // npx installs under ~/.npm, so install under a hidden folder here too.
  const prefix = path.join(tmp, ".npm");
  const [packed] = JSON.parse(npm(["pack", "--json", "--ignore-scripts", "--pack-destination", tmp], ROOT));
  const files = packed.files.map((f) => f.path);
  assert.ok(files.every((f) => !/^(test|\.sessions|workspace|experiments)\/|settings\.local|^agents\.json|\.env/.test(f)), files.join("\n"));
  try {
    npm(["install", "--no-audit", "--no-fund", "--ignore-scripts", "--prefer-offline", "--prefix", prefix, path.join(tmp, packed.filename)], tmp);
  } catch (err) {
    return t.skip(`could not install the dependencies: ${err.message.split("\n")[0]}`);
  }

  const pi = path.join(tmp, "pi");
  fs.writeFileSync(pi, "#!/bin/sh\nwhile read -r line; do :; done\n", { mode: 0o755 });
  const port = await new Promise((r) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => r(port)); });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^PI_/.test(k)));
  const server = spawn(path.join(prefix, "node_modules", ".bin", "pistudio"), [], { cwd: tmp, env: { ...env, HOME: tmp, PI_BIN: pi, PORT: String(port) }, stdio: "ignore" });
  t.after(() => server.kill("SIGTERM"));

  let page = "";
  for (let i = 0; i < 100 && !page; i++) {
    page = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text()).catch(() => "");
    if (!page) await new Promise((r) => setTimeout(r, 100));
  }
  assert.match(page, /<title>Pi Studio/);
  assert.equal((await fetch(`http://127.0.0.1:${port}/favicon.svg`)).status, 200);
  assert.ok(fs.existsSync(path.join(tmp, ".pistudio", "agents.json")));
  assert.equal(fs.statSync(path.join(tmp, ".pistudio")).mode & 0o777, 0o700);
  const code = path.join(prefix, "node_modules", "pistudio");
  for (const name of ["agents.json", ".sessions", "settings.local.json"]) assert.ok(!fs.existsSync(path.join(code, name)), name);
});
