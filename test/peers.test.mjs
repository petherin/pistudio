import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import { PeerPairingManager, loadPeerSettings, publicPeerSettings } from "../lib/peers.mjs";

const SERVER_PATH = path.resolve(import.meta.dirname, "..", "server.mjs");

async function waitForServer(baseUrl) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/agents`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Server at ${baseUrl} did not start in time`);
}

function startMockCloudServer(agentId, agentName) {
  const messages = [{ id: "m1", role: "assistant", text: `Hello from ${agentName}`, ts: Date.now() }];
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/agents?")) {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ agents: [{ id: agentId, name: agentName, status: "RUNNING", repo: "acme-org/demo", updatedAt: new Date().toISOString() }] })
        );
        return;
      }
      if (req.method === "GET" && req.url === `/agents/${agentId}/messages`) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ messages }));
        return;
      }
      if (req.method === "POST" && req.url === `/agents/${agentId}/messages`) {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const text = JSON.parse(body || "{}").message || "";
          messages.push({ id: `u-${Date.now()}`, role: "user", text, ts: Date.now() });
          messages.push({ id: `a-${Date.now()}`, role: "assistant", text: `${agentName}_ACK: ${text}`, ts: Date.now() });
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    srv.listen(0, "127.0.0.1", () => resolve({ server: srv, url: `http://127.0.0.1:${srv.address().port}` }));
  });
}

test("PeerPairingManager enforces approval, 6-digit code, lockout, token hashing, and revocation", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-studio-peers-unit-"));
  try {
    const file = path.join(tmp, "settings.local.json");
    const mgr = new PeerPairingManager(file);
    mgr.setDisplayName("Bob");

    const req = mgr.createRequest("Alice");
    assert.match(req.code, /^\d{3}-\d{3}$/);
    assert.equal(mgr.verify(req.requestId, req.code).status, 403);

    mgr.respond(req.requestId, { approve: true, scope: "view" });
    assert.equal(mgr.verify(req.requestId, "000-000").status, 401);

    const verified = mgr.verify(req.requestId, req.code);
    assert.equal(verified.ok, true);
    assert.equal(verified.hostName, "Bob");
    assert.equal(verified.scope, "view");
    assert.ok(verified.token.length >= 64);
    assert.equal(mgr.verify(req.requestId, req.code).status, 404);

    const grant = mgr.authenticate(`Bearer ${verified.token}`);
    assert.equal(grant?.name, "Alice");
    assert.equal(grant?.scope, "view");
    const pub = publicPeerSettings(loadPeerSettings(file));
    assert.equal("tokenHash" in pub.grants[0], false);

    assert.equal(mgr.revokeGrant(verified.grantId), true);
    assert.equal(mgr.authenticate(`Bearer ${verified.token}`), null);

    // Grants expire automatically after 24h
    const { token: expTok } = mgr.createGrantForPeer("Temp", "message", 1_000);
    assert.ok(mgr.authenticate(`Bearer ${expTok}`, 1_000 + 60_000));
    assert.equal(mgr.authenticate(`Bearer ${expTok}`, 1_000 + 25 * 3600 * 1000), null);

    const req2 = mgr.createRequest("Eve");
    mgr.respond(req2.requestId, { approve: true, scope: "message" });
    for (let i = 0; i < 5; i++) assert.equal(mgr.verify(req2.requestId, "999-999").status, 401);
    assert.equal(mgr.verify(req2.requestId, req2.code).status, 404);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Peer Pairing E2E: mutual 6-digit pairing shares ONLY cloud agents (never local Pi agents) and supports revocation", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-studio-peers-e2e-"));
  const mockPi = path.join(tmp, "mock-pi.mjs");
  fs.writeFileSync(
    mockPi,
    `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") fs.appendFileSync(${JSON.stringify(path.join(tmp, "local-prompts.log"))}, line + "\\n");
  console.log(JSON.stringify({ type: "response", id: cmd.id, success: true, data: cmd.type === "get_messages" ? { messages: [] } : {} }));
});
`,
    { mode: 0o755 }
  );

  const cloudA = await startMockCloudServer("alice-c1", "AliceCloud");
  const cloudB = await startMockCloudServer("bob-c1", "BobCloud");

  const portAlice = 4700 + Math.floor(Math.random() * 150);
  const portBob = portAlice + 1;
  const urlAlice = `http://127.0.0.1:${portAlice}`;
  const urlBob = `http://127.0.0.1:${portBob}`;

  // Each Studio has 1 local Pi agent (must NEVER be shared) + 1 cloud agent (shared)
  const rosterAlice = path.join(tmp, "alice-agents.json");
  const rosterBob = path.join(tmp, "bob-agents.json");
  fs.writeFileSync(rosterAlice, JSON.stringify([{ id: "alice-local", name: "AliceLocal", role: "Local", avatar: "fox", color: "#38bdf8", cwd: tmp }]));
  fs.writeFileSync(rosterBob, JSON.stringify([{ id: "bob-local", name: "BobLocal", role: "Local", avatar: "robot", color: "#34d399", cwd: tmp }]));

  const settingsAlice = path.join(tmp, "alice-settings.json");
  const settingsBob = path.join(tmp, "bob-settings.json");
  fs.writeFileSync(settingsAlice, JSON.stringify({
    peers: { displayName: "Alice", connections: [], grants: [] },
    cloud: { onlyMine: true, activeOnly: true, customConnectors: [{ id: "ac", name: "AlicePlatform", baseUrl: cloudA.url, enabled: true }] },
  }));
  fs.writeFileSync(settingsBob, JSON.stringify({
    peers: { displayName: "Bob", connections: [], grants: [] },
    cloud: { onlyMine: true, activeOnly: true, customConnectors: [{ id: "bc", name: "BobPlatform", baseUrl: cloudB.url, enabled: true }] },
  }));

  const procAlice = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, PI_ENABLE_PEERS: "1", PORT: String(portAlice), PI_BIN: mockPi, PI_ROSTER_FILE: rosterAlice, PI_SETTINGS_FILE: settingsAlice, PI_SESSIONS_ROOT: path.join(tmp, "s-alice") },
    stdio: "ignore",
  });
  const procBob = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, PI_ENABLE_PEERS: "1", PORT: String(portBob), PI_BIN: mockPi, PI_ROSTER_FILE: rosterBob, PI_SETTINGS_FILE: settingsBob, PI_SESSIONS_ROOT: path.join(tmp, "s-bob") },
    stdio: "ignore",
  });

  try {
    await Promise.all([waitForServer(urlAlice), waitForServer(urlBob)]);
    await Promise.all([
      fetch(`${urlAlice}/api/cloud/sync`, { method: "POST" }),
      fetch(`${urlBob}/api/cloud/sync`, { method: "POST" }),
    ]);

    // 1. Alice requests MUTUAL pairing with Bob
    const start = await (await fetch(`${urlAlice}/api/peers/connect/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: urlBob, mutual: true, myUrl: urlAlice }),
    })).json();
    assert.equal(start.ok, true);
    assert.equal(start.mutual, true);

    // 2. Bob approves with message scope
    const bobPeers = await (await fetch(`${urlBob}/api/peers`)).json();
    const { requestId, code } = bobPeers.pending[0];
    await fetch(`${urlBob}/api/peers/pair/respond`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId, approve: true, scope: "message", confirmedRequesterUrl: urlAlice }),
    });

    // 3. Alice verifies with the single 6-digit code
    const verified = await (await fetch(`${urlAlice}/api/peers/connect/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: urlBob, requestId, code, mutual: true, reverseScope: "message" }),
    })).json();
    assert.equal(verified.ok, true);
    assert.equal(verified.mutual, true);

    // Trigger sync on Bob too so mutual connection finishes deterministically
    await fetch(`${urlBob}/api/cloud/sync`, { method: "POST" });

    // 4. Alice sees BobCloud (NOT BobLocal); Bob sees AliceCloud (NOT AliceLocal)
    const { agents: aliceAgents } = await (await fetch(`${urlAlice}/api/agents`)).json();
    const { agents: bobAgents } = await (await fetch(`${urlBob}/api/agents`)).json();
    const bobOnAlice = aliceAgents.filter((a) => a.cloudSource === "peer");
    const aliceOnBob = bobAgents.filter((a) => a.cloudSource === "peer");
    assert.equal(bobOnAlice.length, 1);
    assert.equal(bobOnAlice[0].name, "BobCloud");
    assert.equal(aliceOnBob.length, 1);
    assert.equal(aliceOnBob[0].name, "AliceCloud");

    // 5. Alice messages BobCloud through her Studio
    const replyRes = await (await fetch(`${urlAlice}/api/agents/${bobOnAlice[0].id}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "Hi BobCloud!\n@ask[bob-local]: PEER_MUST_NOT_REACH_LOCAL" }),
    })).json();
    assert.equal(replyRes.ok, true);
    assert.ok(replyRes.messages.some((m) => (m.text || "").includes("BobCloud_ACK")));

    // A peer-controlled cloud reply must not indirectly prompt Bob's local Pi.
    await fetch(`${urlBob}/api/cloud/sync`, { method: "POST" });
    assert.equal(fs.existsSync(path.join(tmp, "local-prompts.log")), false);
    assert.ok(JSON.parse(fs.readFileSync(`${settingsBob}.peer-relay.json`, "utf8")).length > 0);

    // 6. Bob revokes Alice -> BobCloud disappears from Alice's mat
    const bobAfter = await (await fetch(`${urlBob}/api/peers`)).json();
    await fetch(`${urlBob}/api/peers/grants/${bobAfter.grants[0].id}`, { method: "DELETE" });
    await fetch(`${urlAlice}/api/cloud/sync`, { method: "POST" });
    const { agents: aliceAfterRevoke } = await (await fetch(`${urlAlice}/api/agents`)).json();
    assert.equal(aliceAfterRevoke.filter((a) => a.cloudSource === "peer").length, 0);
  } finally {
    procAlice.kill("SIGTERM");
    procBob.kill("SIGTERM");
    cloudA.server.close();
    cloudB.server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
