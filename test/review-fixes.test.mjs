import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PeerPairingManager, validatePeerUrl, listPeerAgents, sendPeerAgentMessage } from "../lib/peers.mjs";
import { PeerRelayPolicy } from "../lib/peer-relay-policy.mjs";
import { saveTrackerSettings } from "../lib/tracker.mjs";
import { listCopilotCloudAgents, listClaudeCloudAgents } from "../lib/cloud-agents.mjs";

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-review-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "settings.json");
}

test("peer transport requires HTTPS off loopback, including saved connections", async () => {
  for (const url of ["http://127.0.0.1:4173", "http://[::1]:4173", "http://localhost:4173", "https://studio.example"]) {
    assert.equal(validatePeerUrl(url), url);
  }
  for (const url of ["http://192.168.1.2:4173", "http://studio.example", "http://localhost.evil.test", "http://127.evil.test", "https://user:pass@studio.example", "https://studio.example/path"]) {
    assert.throws(() => validatePeerUrl(url));
  }
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error("must not fetch"); };
  await assert.rejects(listPeerAgents({ url: "http://10.0.0.1", token: "secret" }, { fetchImpl }), /HTTPS/);
  await assert.rejects(sendPeerAgentMessage({ cloudMeta: {} }, "hello", { url: "http://10.0.0.1", token: "secret" }, { fetchImpl }), /HTTPS/);
  assert.equal(calls, 0);
  await listPeerAgents({ url: "https://studio.example", token: "secret" }, { fetchImpl: async (_url, opts) => {
    assert.equal(opts.redirect, "error");
    return { ok: true, json: async () => ({ agents: [] }) };
  } });
});

test("mutual pairing requires explicit confirmation of the exact reverse origin", (t) => {
  const manager = new PeerPairingManager(temporary(t));
  const req = manager.createRequest("Alice", { mutual: true, requesterUrl: "https://alice.example" });
  assert.throws(() => manager.respond(req.requestId, { approve: true }), /confirm/);
  assert.equal(manager.verify(req.requestId, req.code).status, 403);
  assert.throws(() => manager.respond(req.requestId, { approve: true, confirmedRequesterUrl: "https://other.example" }), /confirm/);
  manager.respond(req.requestId, { approve: true, confirmedRequesterUrl: req.requesterUrl });
  assert.equal(manager.verify(req.requestId, req.code).requesterUrl, req.requesterUrl);
});

test("tracker settings preserve credentials and 0600 even with a pre-existing permissive temporary file", (t) => {
  const file = temporary(t);
  fs.writeFileSync(file, JSON.stringify({ cloud: { apiKey: "secret" }, peers: { token: "secret" } }), { mode: 0o600 });
  fs.writeFileSync(`${file}.tmp`, "", { mode: 0o644 });
  saveTrackerSettings(file, { trackerPath: "/tmp/tracker.md" });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(file)).cloud.apiKey, "secret");
});

test("peer conversation restriction survives restart and propagates through cloud relays", (t) => {
  const file = temporary(t);
  let policy = new PeerRelayPolicy(file);
  const local = { id: "local", kind: "local" };
  assert.equal(policy.allow("owner-cloud", local), true);
  policy.mark("peer-contacted-cloud");
  policy = new PeerRelayPolicy(file);
  assert.equal(policy.allow("peer-contacted-cloud", local), false);
  assert.equal(policy.allow("peer-contacted-cloud", { id: "second-cloud", kind: "cloud" }), true);
  policy = new PeerRelayPolicy(file);
  assert.equal(policy.allow("second-cloud", local), false);
});

test("Copilot fallback and Claude search apply recency to drafts too", async () => {
  const nowMs = Date.parse("2026-12-22T15:00:00Z");
  const prs = [
    { number: 1, title: "old draft", isDraft: true, updatedAt: "2020-01-01T00:00:00Z" },
    { number: 2, title: "recent draft", isDraft: true, updatedAt: "2026-12-22T14:00:00Z" },
    { number: 3, title: "old ready", isDraft: false, updatedAt: "2020-01-01T00:00:00Z" },
  ].map((pr) => ({ ...pr, repository: { nameWithOwner: "acme-org/demo" }, url: `https://github.com/acme-org/demo/pull/${pr.number}` }));
  const execGh = async (args) => {
    if (args[0] !== "search") throw new Error("Force fallback search");
    return JSON.stringify(prs);
  };
  for (const list of [listCopilotCloudAgents, listClaudeCloudAgents]) {
    const filtered = await list({ activeOnly: true }, { nowMs, execGh });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].cloudMeta.prNumber, 2);
    assert.equal((await list({ activeOnly: false }, { nowMs, execGh })).length, 3);
  }
});
