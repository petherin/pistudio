// "Sign in to GitHub" in the cloud Setup list, through the real server with a fake `gh`. Nothing leaves this machine.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const MOCK_GH = `#!/usr/bin/env node
const all = process.argv.slice(2).join(" ");
if (all.startsWith("auth login --web")) {
  process.stderr.write("! One-time code (AB12-CD34) copied to clipboard\\nOpen this URL to continue in your web browser: https://github.com/login/device\\n");
  setTimeout(() => process.exit(0), 200);
} else if (all === "--version") process.stdout.write("gh version 2.97.0");
else process.exit(1);
`;

const freePort = () =>
  new Promise((resolve) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

async function startServer(t, extraEnv = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-studio-ghlogin-"));
  fs.writeFileSync(path.join(tmp, "gh.mjs"), MOCK_GH, { mode: 0o755 });
  fs.writeFileSync(path.join(tmp, "agents.json"), "[]");
  const port = await freePort();
  const env = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  const server = spawn(process.execPath, [path.join(import.meta.dirname, "..", "server.mjs")], {
    env: { ...env, PORT: String(port), PI_BIN: path.join(tmp, "missing-pi"), PI_GH_BIN: path.join(tmp, "gh.mjs"), PI_ROSTER_FILE: path.join(tmp, "agents.json"), PI_SETTINGS_FILE: path.join(tmp, "settings.local.json"), PI_SESSIONS_ROOT: path.join(tmp, "sessions"), PI_CODING_AGENT_DIR: tmp, PI_AUTH_FILE: path.join(tmp, "auth.json"), PI_DEFAULT_CWD: tmp, ...extraEnv },
    stdio: "ignore",
  });
  t.after(() => {
    server.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${url}/api/agents`).then((r) => r.ok, () => false)) return url;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
}

test("Sign in to GitHub shows the one-time code and reports success", async (t) => {
  const url = await startServer(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const events = await fetch(`${url}/api/events`, { signal: controller.signal });
  const reader = events.body.getReader();
  const res = await fetch(`${url}/api/github/login`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(res.status, 200);
  let text = "";
  while (!/github_login_done/.test(text)) {
    const { value, done } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  const data = (name) => JSON.parse(decodeURIComponent(new RegExp(`event: ${name}\\ndata: (.*)`).exec(text)[1]));
  assert.equal(data("github_login").code, "AB12-CD34");
  assert.equal(data("github_login_done").ok, true);
});

test("Sign in to GitHub refuses while GH_TOKEN would override it", async (t) => {
  const url = await startServer(t, { GH_TOKEN: "dummy" });
  const res = await fetch(`${url}/api/github/login`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /GH_TOKEN/);
});
