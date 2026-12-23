// Studio can run commands and has no login, so it must answer only to its own machine. Real server, fake Pi.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function studio(t, extraEnv) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-studio-local-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmp, "agents.json"), "[]");
  fs.writeFileSync(path.join(tmp, "settings.json"), JSON.stringify({ peers: { connections: [{ id: "p1", name: "Bob", url: "http://127.0.0.1:1", token: "x" }] } }));
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), PI_BIN: path.join(tmp, "no-pi"), PI_ROSTER_FILE: path.join(tmp, "agents.json"), PI_SETTINGS_FILE: path.join(tmp, "settings.json"), PI_SESSIONS_ROOT: path.join(tmp, "s"), PI_CODING_AGENT_DIR: tmp, PI_AUTH_FILE: path.join(tmp, "auth.json"), PI_DEFAULT_CWD: tmp };
  delete env.PI_ENABLE_PEERS;
  const server = spawn(process.execPath, [path.join(import.meta.dirname, "..", "server.mjs")], { env: { ...env, ...extraEnv }, stdio: "ignore" });
  t.after(() => server.kill());
  const ask = (route, headers = {}, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: route, method: body ? "POST" : "GET", headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", ...headers } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    req.end(body && JSON.stringify(body));
  });
  for (let i = 0; i < 100; i++) {
    if (await ask("/api/agents").then(() => true, () => false)) return ask;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Studio did not start");
}

test("requests through a proxy or another host name are refused", async (t) => {
  const ask = await studio(t);
  for (const headers of [{}, { host: "localhost:9000" }, { host: "[::1]:4173" }]) assert.equal((await ask("/api/agents", headers)).status, 200, JSON.stringify(headers));
  for (const headers of [{ host: "studio.example.com" }, { host: "127.0.0.1.evil.example" }, { "x-forwarded-for": "203.0.113.9" }, { forwarded: "for=203.0.113.9" }, { via: "1.1 proxy" }]) {
    for (const route of ["/", "/api/agents", "/api/events"]) assert.equal((await ask(route, headers)).status, 403, `${route} ${JSON.stringify(headers)}`);
    assert.equal((await ask("/api/agents/a/prompt", headers, { message: "!id" })).status, 403);
  }
});

test("pairing is off by default, including saved connections", async (t) => {
  const ask = await studio(t);
  assert.equal((await ask("/api/peers")).status, 404);
  assert.equal((await ask("/API/Peer/pair/request", {}, { requesterName: "x" })).status, 404);
  assert.deepEqual(JSON.parse((await ask("/api/cloud/sync", {}, {})).text).errors, {}, "a saved teammate is not contacted");
});

test("turning pairing on opens only the pairing routes to a proxy", async (t) => {
  const ask = await studio(t, { PI_ENABLE_PEERS: "1" });
  const proxied = { host: "studio.example.com", "x-forwarded-for": "203.0.113.9" };
  assert.equal((await ask("/api/peer/pair/request", proxied, { requesterName: "x" })).status, 201);
  assert.equal((await ask("/api/peer/agents", proxied)).status, 401);
  for (const route of ["/api/peers", "/api/agents", "/api/peer/../agents"]) assert.notEqual((await ask(route, proxied)).status, 200, route);
});
