import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { BUNDLED_CURSOR_ENTRY } from "../lib/cursor-extension.mjs";

const SERVER_PATH = path.join(import.meta.dirname, "..", "server.mjs");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

function createMockPiBin(dir) {
  const binPath = path.join(dir, "mock-pi");
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "check") {
  const pi = args.indexOf("--provider");
  const provider = pi >= 0 ? args[pi + 1] : "unknown";
  if (provider === "cursor") {
    console.log(JSON.stringify({ status: "not_ready", provider, reason: "provider_not_found" }));
  } else {
    console.log(JSON.stringify({ status: provider === "github-copilot" ? "ready" : "not_ready", provider }));
  }
  process.exit(0);
}

require("fs").appendFileSync(process.env.PI_CODING_AGENT_DIR + "/launches.jsonl", JSON.stringify({ id: process.env.PI_AGENT_ID, args }) + "\\n");

// Mimic a Cursor catalogue that is unavailable during CLI model resolution.
if (args.includes("claude-opus-5-6-xhigh")) process.exit(2);
const restoreWarning = "Warning: Could not restore model cursor/claude-opus-5-6-xhigh. Using github-copilot/gpt-6.1-sol\\n";
if (process.env.PI_AGENT_ID === "opus") process.stderr.write(restoreWarning + "Another startup warning\\n");
let cursorSynced = false;
let model = { provider: "github-copilot", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true };
let thinkingLevel = "medium";
let steeringMode = "one-at-a-time";
let followUpMode = "one-at-a-time";
const history = [];

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const rec = JSON.parse(line);
    if (rec.type === "extension_ui_response") {
      emit({ type: "extension_ui_request", method: "notify", message: "Dialog answered: " + JSON.stringify(rec) });
      continue;
    }
    if (rec.type === "prompt" && rec.message.includes("CRASH")) process.exit(1);
    if (rec.type === "prompt" && rec.message.includes("LATE_WARNING")) process.stderr.write(restoreWarning);
    if (rec.type === "get_state") {
      emit({ id: rec.id, type: "response", command: "get_state", success: true, data: { model, thinkingLevel, steeringMode, followUpMode } });
    } else if (rec.type === "get_available_models") {
      emit({ id: rec.id, type: "response", command: "get_available_models", success: true, data: { models: [model, { provider: "cursor", id: "composer-2.5", name: "Composer 2.5", reasoning: true }, ...(cursorSynced ? [{ provider: "cursor", id: "claude-opus-5-6-xhigh", name: "Opus 5.6", reasoning: true }] : [])] } });
    } else if (rec.type === "get_commands") {
      emit({ id: rec.id, type: "response", command: "get_commands", success: true, data: { commands: [{ name: "cursor-sync-models", description: "Sync Cursor models" }] } });
    } else if (rec.type === "get_session_stats") {
      emit({ id: rec.id, type: "response", command: "get_session_stats", success: true, data: { tokens: { total: 420 }, cost: 0.0012, contextUsage: { tokens: 420, contextWindow: 200000, percent: 1 } } });
    } else if (rec.type === "get_messages") {
      emit({ id: rec.id, type: "response", command: "get_messages", success: true, data: { messages: history } });
    } else if (rec.type === "set_model") {
      model = { provider: rec.provider, id: rec.modelId, name: rec.modelId, reasoning: true };
      emit({ id: rec.id, type: "response", command: "set_model", success: true, data: model });
    } else if (rec.type === "set_thinking_level") {
      thinkingLevel = rec.level;
      emit({ id: rec.id, type: "response", command: "set_thinking_level", success: true, data: {} });
    } else if (rec.type === "set_steering_mode") {
      steeringMode = rec.mode;
      emit({ id: rec.id, type: "response", command: "set_steering_mode", success: true, data: {} });
    } else if (rec.type === "compact" || rec.type === "abort" || rec.type === "new_session") {
      emit({ id: rec.id, type: "response", command: rec.type, success: true, data: { cancelled: false } });
    } else if (rec.type === "get_fork_messages") {
      emit({ id: rec.id, type: "response", command: "get_fork_messages", success: true, data: { messages: [{ entryId: "e1", text: "first msg" }] } });
    } else if (rec.type === "bash") {
      emit({ id: rec.id, type: "response", command: "bash", success: true, data: { output: "mock-bash: " + rec.command } });
    } else if (rec.type === "prompt" && rec.message === "/cursor-sync-models") {
      cursorSynced = true;
      emit({ id: rec.id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } });
    } else if (rec.type === "prompt" || rec.type === "steer" || rec.type === "follow_up") {
      history.push({ role: "user", content: rec.message, timestamp: Date.now() });
      emit({ id: rec.id, type: "response", command: rec.type, success: true, data: { disposition: "started" } });
      if (rec.message.includes("TRIGGER_DIALOG")) {
        emit({ type: "extension_ui_request", id: "dlg-1", method: "confirm", title: "Approve?", message: "Proceed?" });
      }
      emit({ type: "agent_start" });
      emit({ type: "message_start", message: { role: "assistant" } });
      const plan = [{ type: "thinking", thinking: "Which files matter?" }, { type: "text", text: "Checking the docs." }];
      emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: plan[0].thinking } });
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: plan[1].text } });
      // Two calls to the same tool that finish out of order, one of them failing
      emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "README.md" } });
      emit({ type: "tool_execution_start", toolCallId: "t2", toolName: "read", args: { path: "missing.md" } });
      emit({ type: "tool_execution_end", toolCallId: "t2", toolName: "read", isError: true, result: { content: [{ type: "text", text: "ENOENT" }] } });
      emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "read", isError: false, result: { content: [{ type: "text", text: "readme text" }] } });
      const reply = "Reply to: " + rec.message;
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 2, delta: reply } });
      emit({ type: "message_end", message: { role: "assistant", content: [...plan, { type: "text", text: reply }], stopReason: "stop" } });
      history.push({ role: "assistant", content: [{ type: "text", text: reply }], timestamp: Date.now() });
      // Intentionally emit agent_end WITHOUT agent_settled when message contains NO_SETTLED
      emit({ type: "agent_end" });
      if (!rec.message.includes("NO_SETTLED")) {
        emit({ type: "agent_settled" });
      }
    } else {
      emit({ id: rec.id, type: "response", command: rec.type, success: true, data: {} });
    }
  }
});
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

async function readInitEvent(baseUrl) {
  const abort = new AbortController();
  const res = await fetch(`${baseUrl}/api/events`, { signal: abort.signal });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  while (!buf.includes("\n\n")) buf += dec.decode((await reader.read()).value, { stream: true });
  abort.abort();
  return JSON.parse(decodeURIComponent(buf.match(/^data: (.+)$/m)[1]));
}

async function waitForServer(baseUrl) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/agents`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Server did not start in time");
}

test("Pi Studio E2E: full UI/API/SSE/Mesh/Dialog/Auth/Persistence lifecycle", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-studio-e2e-"));
  const mockPi = createMockPiBin(tmp);
  const rosterFile = path.join(tmp, "agents.json");
  const settingsFile = path.join(tmp, "settings.local.json");
  const sessionsRoot = path.join(tmp, "sessions");
  const authFile = path.join(tmp, "auth.json");
  fs.writeFileSync(authFile, JSON.stringify({ cursor: { type: "oauth", access: "tok", refresh: "ref" } }), { mode: 0o600 });

  // A private Pi config with an unfixed Cursor extension, so the test never depends on this machine's own
  const agentDir = path.join(tmp, "pi-agent");
  const cursorPackage = path.join(agentDir, "npm", "node_modules", "pi-cursor-oauth");
  const cursorSource = "// published 0.2.0, without Studio's fixes";
  const loadsBundledCursor = (id) => {
    const launches = fs.readFileSync(path.join(agentDir, "launches.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    return launches.filter((l) => l.id === id).at(-1).args.includes(BUNDLED_CURSOR_ENTRY);
  };
  fs.mkdirSync(path.join(cursorPackage, "dist"), { recursive: true });
  fs.writeFileSync(path.join(cursorPackage, "package.json"), JSON.stringify({ name: "pi-cursor-oauth", version: "0.2.0" }));
  fs.writeFileSync(path.join(cursorPackage, "dist", "index.js"), cursorSource);
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-cursor-oauth@0.2.0"] }));

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
      PORT: String(port),
      PI_BIN: mockPi,
      PI_ROSTER_FILE: rosterFile,
      PI_SETTINGS_FILE: settingsFile,
      PI_SESSIONS_ROOT: sessionsRoot,
      PI_AUTH_FILE: authFile,
      PI_CODING_AGENT_DIR: agentDir,
      PI_DEFAULT_CWD: tmp,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  proc.stderr.on("data", (chunk) => { serverLog += chunk; });

  // Collect SSE events in background
  const sseEvents = [];
  const sseAbort = new AbortController();

  try {
    await waitForServer(baseUrl);

    // Connect SSE stream
    const ssePromise = (async () => {
      const res = await fetch(`${baseUrl}/api/events`, { signal: sseAbort.signal });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev = (block.match(/^event: (.+)$/m) || [])[1];
          const dataStr = (block.match(/^data: (.+)$/m) || [])[1];
          if (ev && dataStr) sseEvents.push({ event: ev, data: JSON.parse(decodeURIComponent(dataStr)) });
        }
      }
    })().catch(() => {});

    // 1. HTML served cleanly
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes("<title>Pi Studio</title>"));

    // 2. Default 3 General Purpose agents seeded and persisted
    const list1 = await (await fetch(`${baseUrl}/api/agents`)).json();
    assert.equal(list1.agents.length, 3);
    assert.ok(list1.agents.every((a) => a.role === "General Purpose"));
    assert.ok(fs.existsSync(rosterFile));

    // Wait briefly for mock Pi metadata hydration
    await new Promise((r) => setTimeout(r, 1700));

    // 3. Spawn custom agent with customAvatar
    const created = await (
      await fetch(`${baseUrl}/api/agents`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Scout", role: "QA", avatar: "fox", customAvatar: "data:image/webp;base64,AAA" }),
      })
    ).json();
    assert.equal(created.agent.id, "scout");
    assert.equal(created.agent.customAvatar, "data:image/webp;base64,AAA");

    // 4. Visual-only PATCH does NOT restart; prompt PATCH DOES restart
    const p1 = await (
      await fetch(`${baseUrl}/api/agents/scout`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ avatar: "dragon", color: "#10b981" }),
      })
    ).json();
    assert.equal(p1.restarted, false);
    assert.equal(p1.agent.avatar, "dragon");

    const p2 = await (
      await fetch(`${baseUrl}/api/agents/scout`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ systemPrompt: "Always check edge cases" }),
      })
    ).json();
    assert.equal(p2.restarted, true);

    assert.equal((await readInitEvent(baseUrl)).cursorNotice, null, "no Cursor agents, so no notice");

    // 5. Model switch, thinking, queue-modes, compact, fork-messages, position
    const mRes = await (
      await fetch(`${baseUrl}/api/agents/agent-1/model`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "cursor", modelId: "composer-2.5" }),
      })
    ).json();
    assert.equal(mRes.ok, true);
    assert.equal(mRes.model.id, "composer-2.5");

    // An installed Cursor extension is used instead of Studio's copy. Its missing fixes are reported, never applied
    const { cursorNotice } = await readInitEvent(baseUrl);
    assert.match(cursorNotice.command, /^pi remove npm:pi-cursor-oauth && pi install ".*vendor/);
    assert.equal(loadsBundledCursor("agent-1"), false);
    assert.equal(fs.readFileSync(path.join(cursorPackage, "dist", "index.js"), "utf8"), cursorSource);
    // Once it is removed from Pi, Restart Pi picks up Studio's copy and the notice clears
    fs.writeFileSync(path.join(agentDir, "settings.json"), "{}");
    await fetch(`${baseUrl}/api/agents/agent-1/restart`, { method: "POST" });
    await new Promise((r) => setTimeout(r, 1700));
    assert.equal(loadsBundledCursor("agent-1"), true);
    assert.equal((await readInitEvent(baseUrl)).cursorNotice, null);
    assert.ok(sseEvents.some((e) => e.event === "cursor_notice" && e.data.notice === null));
    // Signed out of Cursor, only agents set to Cursor load it, so nobody else is offered its models
    const signedIn = fs.readFileSync(authFile);
    await fetch(`${baseUrl}/api/auth/logout`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "cursor" }) });
    await Promise.all(["agent-1", "agent-2"].map((id) => fetch(`${baseUrl}/api/agents/${id}/restart`, { method: "POST" })));
    await new Promise((r) => setTimeout(r, 1700));
    assert.deepEqual(["agent-1", "agent-2"].map(loadsBundledCursor), [true, false]);
    fs.writeFileSync(authFile, signedIn, { mode: 0o600 });

    // Models can be listed for an agent that does not exist yet, once each however many agents report them
    const { models } = await (await fetch(`${baseUrl}/api/models`)).json();
    const modelIds = models.map((m) => `${m.provider}/${m.id}`);
    assert.ok(modelIds.includes("cursor/composer-2.5"));
    assert.equal(new Set(modelIds).size, modelIds.length);

    // Live-only Opus models are resolved after startup, before the first prompt.
    const opusCreated = await fetch(`${baseUrl}/api/agents`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Opus", provider: "cursor", modelId: "claude-opus-5-6-xhigh" }),
    });
    assert.equal(opusCreated.status, 201);
    const opusPrompt = await fetch(`${baseUrl}/api/agents/opus/prompt`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hello" }),
    });
    assert.equal(opusPrompt.status, 200);
    const opus = await (await fetch(`${baseUrl}/api/agents/opus`)).json();
    assert.equal(opus.agent.provider, "cursor");
    assert.equal(opus.agent.modelId, "claude-opus-5-6-xhigh");
    assert.ok(!opus.messages.some((m) => m.text?.includes("/cursor-sync-models")));
    const invalidModel = await fetch(`${baseUrl}/api/agents/opus/model`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "cursor", modelId: "nonexistent-opus" }),
    });
    assert.equal(invalidModel.status, 500);
    assert.match((await invalidModel.json()).error, /unavailable after model sync/);

    // Pi's restore warning is hidden only until Studio has selected the Cursor model
    assert.match(serverLog, /\[opus stderr\] Another startup warning/);
    assert.ok(!serverLog.includes("Could not restore model"));
    await fetch(`${baseUrl}/api/agents/opus/prompt`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "LATE_WARNING" }),
    });
    await new Promise((r) => setTimeout(r, 200));
    assert.match(serverLog, /\[opus stderr\] Warning: Could not restore model cursor/);
    await fetch(`${baseUrl}/api/agents/opus`, { method: "DELETE" });

    // A Cursor model that really is missing is reported in the terminal too
    await fetch(`${baseUrl}/api/agents`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Ghost", provider: "cursor", modelId: "nonexistent-opus" }),
    });
    const ghostPrompt = await fetch(`${baseUrl}/api/agents/ghost/prompt`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hello" }),
    });
    assert.equal(ghostPrompt.status, 500);
    await new Promise((r) => setTimeout(r, 200));
    assert.match(serverLog, /\[ghost\] Model setup failed: .*unavailable after model sync/);
    await fetch(`${baseUrl}/api/agents/ghost`, { method: "DELETE" });

    for (const [ep, body] of [
      ["thinking", { level: "high" }],
      ["queue-modes", { steeringMode: "all" }],
      ["compact", {}],
      ["position", { x: 250, y: 310 }],
      ["abort", {}],
    ]) {
      const r = await fetch(`${baseUrl}/api/agents/agent-1/${ep}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 200, `${ep} should succeed`);
    }

    // 6. Direct !bash shortcut
    const bashRes = await (
      await fetch(`${baseUrl}/api/agents/agent-1/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "!echo hello" }),
      })
    ).json();
    assert.equal(bashRes.data.output, "mock-bash: echo hello");

    // 7. Mesh send + fallback when agent_settled is omitted (regression test for stuck animation)
    const meshRes = await (
      await fetch(`${baseUrl}/api/mesh/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: "agent-1", to: "agent-2", message: "NO_SETTLED ping" }),
      })
    ).json();
    assert.equal(meshRes.ok, true);
    assert.ok(meshRes.reply.includes("NO_SETTLED ping"));
    await new Promise((r) => setTimeout(r, 50));
    const meshDoneEvents = sseEvents.filter((e) => e.event === "mesh_event" && e.data.status === "done");
    assert.ok(meshDoneEvents.length >= 1, "mesh_event must transition to done even without agent_settled");

    // Unknown mesh target returns 404 cleanly
    const badMesh = await fetch(`${baseUrl}/api/mesh/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: "agent-1", to: "ghost-id", message: "hi" }),
    });
    assert.equal(badMesh.status, 404);

    // 8. Interactive Extension UI dialog round-trip
    await fetch(`${baseUrl}/api/agents/agent-1/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "TRIGGER_DIALOG test" }),
    });
    await new Promise((r) => setTimeout(r, 250));
    assert.ok(sseEvents.some((e) => e.event === "ui_dialog" && e.data.req.id === "dlg-1"));
    // A page that loads now must still learn about the open question
    assert.deepEqual((await readInitEvent(baseUrl)).pendingDialogs.map((d) => [d.agentId, d.req.id]), [["agent-1", "dlg-1"]]);
    const dlgResp = await fetch(`${baseUrl}/api/ui-dialog/respond`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "dlg-1", confirmed: true }),
    });
    assert.equal(dlgResp.status, 200);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(sseEvents.some((e) => e.event === "ui_dialog_closed" && e.data.id === "dlg-1"));
    assert.deepEqual((await readInitEvent(baseUrl)).pendingDialogs, []);

    // Each tool result lands on the call that produced it
    const { messages: chat } = await (await fetch(`${baseUrl}/api/agents/agent-1`)).json();
    assert.deepEqual(
      chat.at(-1).parts.filter((p) => p.type === "tool").map((t) => [t.id, t.done, t.isError, t.output]),
      [["t1", true, false, "readme text"], ["t2", true, true, "ENOENT"]]
    );
    // Thinking, updates, tools, and the reply keep their order instead of running together
    assert.deepEqual(chat.at(-1).parts.map((p) => p.text ?? p.id), ["Which files matter?", "Checking the docs.", "t1", "t2", "Reply to: TRIGGER_DIALOG test"]);

    // 9. Auth provider check includes cursor ready via extension fallback
    const authData = await (await fetch(`${baseUrl}/api/auth/providers`)).json();
    const cursorRow = authData.providers.find((p) => p.provider === "cursor");
    assert.equal(cursorRow?.status, "ready");

    // 9b. Cross-origin POST is rejected (CSRF protection)
    const csrfRes = await fetch(`${baseUrl}/api/agents/agent-1/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ message: "!id" }),
    });
    assert.equal(csrfRes.status, 403);

    // 9c. Concurrent mesh calls to same target serialize and each gets its own reply
    const [mA, mB] = await Promise.all([
      fetch(`${baseUrl}/api/mesh/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: "agent-1", to: "agent-2", message: "FIRST_CALL" }),
      }).then((r) => r.json()),
      fetch(`${baseUrl}/api/mesh/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: "agent-3", to: "agent-2", message: "SECOND_CALL" }),
      }).then((r) => r.json()),
    ]);
    assert.ok(mA.reply.includes("FIRST_CALL"));
    assert.ok(mB.reply.includes("SECOND_CALL"));

    // 9d. A crashed agent fails fast, keeps its history, and comes back after a restart
    const postTo3 = (ep, body = {}) =>
      fetch(`${baseUrl}/api/agents/agent-3/${ep}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const getAgent3 = async () => (await fetch(`${baseUrl}/api/agents/agent-3`, { signal: AbortSignal.timeout(2000) })).json();
    assert.equal((await postTo3("prompt", { message: "CRASH" })).status, 500);
    const crashed = await getAgent3();
    assert.equal(crashed.agent.running, false);
    assert.equal(crashed.agent.status, "stopped");
    assert.ok(crashed.messages.some((m) => m.text === "CRASH"));
    assert.equal((await postTo3("prompt", { message: "anyone there?" })).status, 500);
    assert.equal((await postTo3("restart")).status, 200);
    await new Promise((r) => setTimeout(r, 1800));
    const revived = await getAgent3();
    assert.equal(revived.agent.running, true);
    assert.equal(revived.agent.status, "idle");
    assert.equal(revived.agent.lastError, null);

    // 10. Delete agent updates roster on disk
    const delRes = await fetch(`${baseUrl}/api/agents/scout`, { method: "DELETE" });
    assert.equal(delRes.status, 200);
    const savedRoster = JSON.parse(fs.readFileSync(rosterFile, "utf8"));
    assert.ok(!savedRoster.some((a) => a.id === "scout"));

    // 11. With every agent gone, models are still listed, including those Cursor shows only after a sync
    const { agents: left } = await (await fetch(`${baseUrl}/api/agents`)).json();
    for (const a of left) await fetch(`${baseUrl}/api/agents/${a.id}`, { method: "DELETE" });
    const listed = (await (await fetch(`${baseUrl}/api/models`)).json()).models.map((m) => `${m.provider}/${m.id}`);
    assert.ok(listed.includes("cursor/claude-opus-5-6-xhigh"));

    // 12. Work tracker API persists path locally and serves parsed sections read-only
    const emptyTracker = await (await fetch(`${baseUrl}/api/tracker`)).json();
    assert.equal(emptyTracker.configured, false);
    const sampleTracker = path.join(tmp, "ticket-tracker.md");
    fs.writeFileSync(
      sampleTracker,
      "# Active Ticket Tracker\n\n**Last updated:** 2026-12-22 14:00 UTC\n\n## Resume Here\n1. Ship Work panel\n\n## Summary Board\n| Ticket | Status |\n| --- | --- |\n| DEMO-1 | Done |\n"
    );
    const savedTracker = await (
      await fetch(`${baseUrl}/api/tracker/settings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ trackerPath: sampleTracker }),
      })
    ).json();
    assert.equal(savedTracker.exists, true);
    assert.match(savedTracker.parsed.resumeHere.body, /Ship Work panel/);
    assert.match(savedTracker.parsed.summaryBoard.body, /DEMO-1/);
    const reloadedTracker = await (await fetch(`${baseUrl}/api/tracker`)).json();
    assert.equal(reloadedTracker.path, sampleTracker);

    sseAbort.abort();
    await ssePromise;
  } finally {
    proc.kill("SIGTERM");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
