import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import { saveTrackerSettings, loadTrackerSettings } from "../lib/tracker.mjs";
import {
  loadCloudSettings,
  saveCloudSettings,
  publicCloudSettings,
  listCopilotCloudAgents,
  fetchCopilotCloudConversation,
  sendCopilotCloudFollowup,
  listCursorCloudAgents,
  isActiveOrRecentCursorAgent,
  fetchCursorCloudConversation,
  sendCursorCloudFollowup,
  listClaudeCloudAgents,
  listCustomCloudAgents,
  sendCustomCloudFollowup,
} from "../lib/cloud-agents.mjs";
import { parseCloudAskDirectives, resolveLocalAgent, formatCloudRelayPreamble } from "../lib/cloud-relay.mjs";

const SERVER_PATH = path.resolve(import.meta.dirname, "..", "server.mjs");

function startMockCursorCloudApi() {
  const conversations = {
    "bc_123": [
      { id: "m1", type: "user_message", text: "Fix the flaky test", createdAt: "2026-12-22T12:00:00Z" },
      { id: "m2", type: "assistant_message", text: "Investigating test suite now.", createdAt: "2026-12-22T12:01:00Z" },
    ],
  };
  const agent = {
    id: "bc_123",
    name: "Fix flaky test",
    status: "RUNNING",
    source: { repository: "https://github.com/acme-org/demo-app" },
    target: { branchName: "cursor/fix-flaky", prUrl: "https://github.com/acme-org/demo-app/pull/999" },
    summary: "Working on test stabilization",
    createdAt: "2026-12-22T12:00:00Z",
  };

  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (!req.headers.authorization?.startsWith("Basic ")) {
        res.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (req.method === "POST" && req.url === "/v0/agents") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const parsed = JSON.parse(body || "{}");
          res.writeHead(201, { "content-type": "application/json" }).end(
            JSON.stringify({
              id: "bc_new_1",
              name: "Launched cloud task",
              status: "CREATING",
              source: parsed.source,
              target: { branchName: parsed.target?.branchName || "cursor/launched", url: "https://cursor.com/agents/bc_new_1" },
            })
          );
        });
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/v0/agents?")) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ agents: [agent] }));
        return;
      }
      if (req.method === "GET" && req.url === "/v0/agents/bc_123") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(agent));
        return;
      }
      if (req.method === "GET" && req.url === "/v0/agents/bc_123/conversation") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ messages: conversations.bc_123 }));
        return;
      }
      if (req.method === "POST" && req.url === "/v0/agents/bc_123/followup") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const parsed = JSON.parse(body || "{}");
          conversations.bc_123.push({
            id: `m-${Date.now()}`,
            type: "user_message",
            text: parsed.prompt?.text || "",
            createdAt: new Date().toISOString(),
          });
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "bc_123" }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      resolve({ server: srv, url: `http://127.0.0.1:${port}`, conversations });
    });
  });
}

test("cloud settings persist alongside trackerPath, validate filters, and never expose API keys", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-studio-cloud-cfg-"));
  try {
    const file = path.join(tmp, "settings.local.json");
    saveTrackerSettings(file, { trackerPath: path.join(tmp, "tracker.md") });
    const saved = saveCloudSettings(file, {
      copilotEnabled: true,
      copilotOwner: "acme-org",
      copilotRepo: "acme-org/demo-app",
      cursorEnabled: true,
      cursorApiKey: "cur_secret_value",
    });
    assert.equal(saved.cursorApiKey, "cur_secret_value");
    assert.equal(loadTrackerSettings(file).trackerPath, path.join(tmp, "tracker.md"));

    // Saving again without cursorApiKey preserves the stored key
    saveCloudSettings(file, { copilotEnabled: true, copilotOwner: "acme-org", cursorEnabled: true });
    assert.equal(loadCloudSettings(file).cursorApiKey, "cur_secret_value");

    const pub = publicCloudSettings(loadCloudSettings(file), {});
    assert.equal(pub.hasCursorApiKey, true);
    assert.equal(pub.cursorKeySource, "local");
    assert.equal("cursorApiKey" in pub, false);

    assert.throws(() => saveCloudSettings(file, { copilotRepo: "not a repo; rm -rf /" }), /owner\/repo/);
    assert.throws(() => saveCloudSettings(file, { copilotOwner: "bad/owner" }), /owner\/org/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("GitHub Copilot cloud adapter lists PRs, maps status, loads comments, and posts follow-ups", async () => {
  const calls = [];
  const comments = [{ id: 1, user: { login: "Copilot", type: "Bot" }, body: "Initial draft ready.", created_at: "2026-12-22T10:00:00Z" }];
  const execGh = async (args) => {
    calls.push(args);
    if (args[0] === "agent-task" && args[1] === "list") {
      return JSON.stringify([
        {
          id: "task-42",
          name: "Fix retry backoff",
          pullRequestNumber: 42,
          pullRequestState: "OPEN",
          pullRequestTitle: "Fix retry backoff",
          pullRequestUrl: "https://github.com/acme-org/demo/pull/42",
          repository: "acme-org/demo",
          state: "in_progress",
          createdAt: "2026-12-22T09:50:00Z",
          updatedAt: new Date().toISOString(),
        },
      ]);
    }
    if (args[0] === "search") {
      return JSON.stringify([
        {
          number: 42,
          title: "Fix retry backoff",
          url: "https://github.com/acme-org/demo/pull/42",
          repository: { nameWithOwner: "acme-org/demo" },
          isDraft: true,
          body: "Automated PR by Copilot",
          createdAt: "2026-12-22T09:50:00Z",
          updatedAt: "2026-12-22T10:00:00Z",
        },
      ]);
    }
    if (args[0] === "pr" && args[1] === "comment") {
      const bodyIdx = args.indexOf("--body");
      comments.push({ id: 2, user: { login: "peter", type: "User" }, body: args[bodyIdx + 1], created_at: "2026-12-22T10:05:00Z" });
      return "";
    }
    if (args[0] === "pr" && args[1] === "view") {
      return JSON.stringify({
        number: 42,
        title: "Fix retry backoff",
        url: "https://github.com/acme-org/demo/pull/42",
        isDraft: false,
        headRefName: "copilot/fix-42",
        body: "Automated PR by Copilot",
        statusCheckRollup: [{ conclusion: "FAILURE" }],
        comments,
      });
    }
    if (args[0] === "api" && args[1].includes("/comments")) return JSON.stringify([comments]);
    throw new Error(`Unexpected gh args: ${args.join(" ")}`);
  };

  const listed = await listCopilotCloudAgents({ copilotRepo: "acme-org/demo" }, { execGh });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].kind, "cloud");
  assert.equal(listed[0].name, "#42 · demo");
  assert.equal(listed[0].status, "thinking");
  assert.equal(calls[0][0], "agent-task");

  await listCopilotCloudAgents({ copilotRepo: "acme-org/demo", copilotOnlyMine: false }, { execGh });
  assert.equal(calls[1][0], "search");
  assert.ok(!calls[1].includes("--involves=@me"));

  const viewed = await fetchCopilotCloudConversation(listed[0], { execGh });
  assert.equal(viewed.status, "error");
  assert.equal(viewed.messages.length, 2);

  const afterComment = await sendCopilotCloudFollowup(viewed, "Please fix the lint error", { execGh });
  assert.equal(afterComment.messages.length, 3);
  assert.equal(afterComment.messages[2].text, "Please fix the lint error");
});

test("Cursor Cloud adapter lists agents, loads conversation, and posts follow-ups", async () => {
  const { server, url } = await startMockCursorCloudApi();
  try {
    const cfg = { cursorApiKey: "test-key" };
    const listed = await listCursorCloudAgents(cfg, { apiBaseUrl: url });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, "Fix flaky test");
    assert.equal(listed[0].status, "thinking");

    const loaded = await fetchCursorCloudConversation(listed[0], cfg, { apiBaseUrl: url });
    assert.equal(loaded.messages.length, 2);

    const updated = await sendCursorCloudFollowup(loaded, "Also check timeouts", cfg, { apiBaseUrl: url });
    assert.equal(updated.messages.length, 3);
    assert.equal(updated.messages[2].text, "Also check timeouts");

    const nowMs = Date.parse("2026-12-22T15:00:00Z");
    assert.equal(isActiveOrRecentCursorAgent({ status: "RUNNING", createdAt: "2020-01-01T00:00:00Z" }, nowMs), true);
    assert.equal(isActiveOrRecentCursorAgent({ status: "FINISHED", updatedAt: "2026-12-22T12:00:00Z" }, nowMs), true);
    assert.equal(isActiveOrRecentCursorAgent({ status: "FINISHED", updatedAt: "2026-12-10T12:00:00Z" }, nowMs), false);
  } finally {
    server.close();
  }
});

test("Claude Code and custom HTTP cloud platforms respect global onlyMine and activeOnly filters", async () => {
  const ghCalls = [];
  const execGh = async (args) => {
    ghCalls.push(args);
    return JSON.stringify([
      {
        number: 12,
        title: "Claude refactor",
        url: "https://github.com/acme-org/demo/pull/12",
        repository: { nameWithOwner: "acme-org/demo" },
        isDraft: true,
        updatedAt: new Date().toISOString(),
      },
    ]);
  };
  const claudeList = await listClaudeCloudAgents({ onlyMine: true, activeOnly: true, claudeRepo: "acme-org/demo" }, { execGh });
  assert.equal(claudeList.length, 1);
  assert.equal(claudeList[0].cloudSource, "claude");
  assert.ok(ghCalls[0].includes("--involves=@me"));

  // Mock generic HTTP cloud platform
  const customMessages = [{ id: "cm1", role: "assistant", text: "Ready from custom platform", ts: Date.now() }];
  let sawOnlyMine = "";
  const srv = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer tok_123") {
      res.writeHead(401).end();
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/agents?")) {
      sawOnlyMine = req.url;
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          agents: [
            { id: "devin-1", name: "Devin Task", status: "RUNNING", repo: "acme-org/demo", updatedAt: new Date().toISOString() },
            { id: "old-1", name: "Old Finished", status: "FINISHED", repo: "acme-org/demo", updatedAt: "2020-01-01T00:00:00Z" },
          ],
        })
      );
      return;
    }
    if (req.method === "GET" && req.url === "/agents/devin-1/messages") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ messages: customMessages }));
      return;
    }
    if (req.method === "POST" && req.url === "/agents/devin-1/messages") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        customMessages.push({ id: "cm2", role: "user", text: JSON.parse(body).message, ts: Date.now() });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const { port } = srv.address();
    const conn = { id: "devin", name: "Devin", baseUrl: `http://127.0.0.1:${port}`, enabled: true, authToken: "tok_123" };
    const listed = await listCustomCloudAgents(conn, { onlyMine: true, activeOnly: true });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, "Devin Task");
    assert.match(sawOnlyMine, /onlyMine=true/);

    const after = await sendCustomCloudFollowup(listed[0], "Run tests", conn);
    assert.equal(after.messages.length, 2);
    assert.equal(after.messages[1].text, "Run tests");
  } finally {
    srv.close();
  }
});

test("cloud relay parser extracts @ask and known @agent mentions without matching unknown handles", () => {
  const map = new Map([["pixel", { id: "pixel", name: "Pixel" }]]);
  const asks = parseCloudAskDirectives(
    "Sure, checking.\n@ask[pixel]: What is the local test command?\n@Pixel: What folder are you in?\n@someoneelse: Ignore this handle",
    map
  );
  assert.deepEqual(asks, [
    { target: "pixel", message: "What is the local test command?", expectsReply: true },
    { target: "Pixel", message: "What folder are you in?", expectsReply: false },
  ]);
  assert.equal(resolveLocalAgent(map, "Pixel")?.id, "pixel");
  assert.match(formatCloudRelayPreamble(map.values()), /@<agent-id>/);
});

test("Cloud agents E2E: server exposes Copilot and Cursor cloud sprites and routes follow-ups", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-studio-cloud-e2e-"));
  const { server: cursorSrv, url: cursorUrl, conversations } = await startMockCursorCloudApi();

  // Mock gh binary
  const mockGh = path.join(tmp, "mock-gh.mjs");
  const commentsFile = path.join(tmp, "comments.json");
  fs.writeFileSync(commentsFile, JSON.stringify([]));
  fs.writeFileSync(
    mockGh,
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const commentsFile = ${JSON.stringify(commentsFile)};
const comments = JSON.parse(fs.readFileSync(commentsFile, "utf8"));
if (args[0] === "agent-task" && args[1] === "list") {
  console.log(JSON.stringify([{
    id: "task-77",
    name: "Copilot PR test",
    pullRequestNumber: 77,
    pullRequestState: "OPEN",
    pullRequestTitle: "Copilot PR test",
    pullRequestUrl: "https://github.com/acme-org/demo/pull/77",
    repository: "acme-org/demo",
    state: "completed",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }]));
} else if (args[0] === "search") {
  console.log(JSON.stringify([{
    number: 77,
    title: "Copilot PR test",
    url: "https://github.com/acme-org/demo/pull/77",
    repository: { nameWithOwner: "acme-org/demo" },
    isDraft: false,
    body: "PR body",
    createdAt: "2026-12-22T11:00:00Z",
    updatedAt: "2026-12-22T11:00:00Z",
  }]));
} else if (args[0] === "pr" && args[1] === "comment") {
  const body = args[args.indexOf("--body") + 1];
  comments.push({ id: comments.length + 1, user: { login: "peter", type: "User" }, body, created_at: new Date().toISOString() });
  fs.writeFileSync(commentsFile, JSON.stringify(comments));
} else if (args[0] === "api" && args[1]?.includes("/comments")) {
  console.log(JSON.stringify([comments]));
} else if (args[0] === "api" && args[1]?.startsWith("user/repos")) {
  console.log(JSON.stringify([
    { full_name: "acme-org/demo", default_branch: "main" },
    { full_name: "acme-org/demo-app", default_branch: "main" },
  ]));
} else if (args[0] === "api" && args[1]?.startsWith("repos/acme-org/demo/branches")) {
  console.log(JSON.stringify([{ name: "feat/test" }, { name: "main" }]));
} else if (args[0] === "agent-task" && args[1] === "create") {
  console.log("https://github.com/acme-org/demo/pull/88");
} else if (args[0] === "issue" && args[1] === "create") {
  console.log("https://github.com/acme-org/demo/issues/88");
} else if (args[0] === "pr" && args[1] === "view") {
  console.log(JSON.stringify({
    number: 77,
    title: "Copilot PR test",
    url: "https://github.com/acme-org/demo/pull/77",
    isDraft: false,
    headRefName: "copilot/pr-77",
    body: "PR body",
    statusCheckRollup: [{ conclusion: "SUCCESS" }],
    comments,
  }));
}
`,
    { mode: 0o755 }
  );

  // Minimal mock Pi binary so we can test live Cloud <-> Local relay with a local sprite
  const mockPi = path.join(tmp, "mock-pi.mjs");
  fs.writeFileSync(
    mockPi,
    `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "get_state") {
    console.log(JSON.stringify({ type: "response", id: cmd.id, success: true, data: { sessionFile: null, thinkingLevel: "medium" } }));
  } else if (cmd.type === "get_messages") {
    console.log(JSON.stringify({ type: "response", id: cmd.id, success: true, data: { messages: [] } }));
  } else if (cmd.type === "get_available_models") {
    console.log(JSON.stringify({ type: "response", id: cmd.id, success: true, data: { models: [] } }));
  } else if (cmd.type === "get_commands") {
    console.log(JSON.stringify({ type: "response", id: cmd.id, success: true, data: { commands: [] } }));
  } else if (cmd.type === "get_session_stats") {
    console.log(JSON.stringify({ type: "response", id: cmd.id, success: true, data: {} }));
  } else if (cmd.type === "prompt") {
    console.log(JSON.stringify({ type: "response", id: cmd.id, success: true, data: {} }));
    const reply = "LOCAL_PIXEL_REPLY: " + cmd.message;
    console.log(JSON.stringify({ type: "message_start", message: { role: "assistant", content: [] } }));
    console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: reply } }));
    console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: reply }] } }));
    console.log(JSON.stringify({ type: "agent_settled" }));
  }
});
`,
    { mode: 0o755 }
  );

  // One local sprite ("pixel") so we can test bidirectional Local <-> Cloud relay
  const rosterFile = path.join(tmp, "agents.json");
  fs.writeFileSync(rosterFile, JSON.stringify([{ id: "pixel", name: "Pixel", role: "Helper", avatar: "robot", color: "#34d399", cwd: tmp }]));
  const settingsFile = path.join(tmp, "settings.local.json");
  const port = 4300 + Math.floor(Math.random() * 400);
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
      PORT: String(port),
      PI_BIN: mockPi,
      PI_ROSTER_FILE: rosterFile,
      PI_SETTINGS_FILE: settingsFile,
      PI_SESSIONS_ROOT: path.join(tmp, "sessions"),
      PI_GH_BIN: mockGh,
      CURSOR_CLOUD_API_URL: cursorUrl,
    },
    stdio: "ignore",
  });

  try {
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${baseUrl}/api/agents`);
        if (r.ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }

    const saveRes = await (
      await fetch(`${baseUrl}/api/cloud/settings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          copilotEnabled: true,
          copilotRepo: "acme-org/demo",
          cursorEnabled: true,
          cursorApiKey: "mock-key",
        }),
      })
    ).json();
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.count, 2);

    const { agents } = await (await fetch(`${baseUrl}/api/agents`)).json();
    assert.equal(agents.length, 3);
    const copilot = agents.find((a) => a.cloudSource === "copilot");
    const cursor = agents.find((a) => a.cloudSource === "cursor");
    assert.ok(copilot && cursor);

    // Local mesh endpoint now includes cloud agents so local sprites can message them
    const { agents: meshAgents } = await (await fetch(`${baseUrl}/api/mesh/agents`)).json();
    assert.equal(meshAgents.length, 3);

    // Local -> Cloud via /api/mesh/send
    const meshToCloud = await (
      await fetch(`${baseUrl}/api/mesh/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: "pixel", to: cursor.id, message: "Hi from local Pixel!" }),
      })
    ).json();
    assert.equal(meshToCloud.ok, true);
    assert.ok(conversations.bc_123.some((m) => m.text.includes("Hi from local Pixel!")));

    // Cloud -> Local -> Cloud via @ask[pixel]: directive detected on sync
    conversations.bc_123.push({
      id: "m-ask-1",
      type: "assistant_message",
      text: "Checking with local team.\n@ask[pixel]: What is the status?",
      createdAt: new Date().toISOString(),
    });
    await fetch(`${baseUrl}/api/cloud/sync`, { method: "POST" });
    const { pending } = await (await fetch(`${baseUrl}/api/relays`)).json();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].message, "What is the status?");
    assert.ok(!conversations.bc_123.some((m) => m.text.includes("LOCAL_PIXEL_REPLY")), "nothing is sent before approval");
    await fetch(`${baseUrl}/api/relays/${pending[0].id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ approve: true }) });
    for (let i = 0; i < 50 && !conversations.bc_123.some((m) => m.text.includes("LOCAL_PIXEL_REPLY")); i++) await new Promise((r) => setTimeout(r, 100));
    const relayedReplies = conversations.bc_123.filter((m) => m.text.includes("LOCAL_PIXEL_REPLY"));
    assert.equal(relayedReplies.length, 1);

    // Second sync must not relay the same message twice
    await fetch(`${baseUrl}/api/cloud/sync`, { method: "POST" });
    assert.equal(conversations.bc_123.filter((m) => m.text.includes("LOCAL_PIXEL_REPLY")).length, 1);

    // Cursor Cloud -> Copilot Cloud relay
    conversations.bc_123.push({
      id: "m-ask-copilot-1",
      type: "assistant_message",
      text: `@ask[${copilot.id}]: Please review the migration PR`,
      createdAt: new Date().toISOString(),
    });
    await fetch(`${baseUrl}/api/cloud/sync`, { method: "POST" });
    const copilotCommentsAfter = JSON.parse(fs.readFileSync(commentsFile, "utf8"));
    assert.ok(copilotCommentsAfter.some((c) => c.body.includes("Please review the migration PR")));

    // Copilot Cloud -> Cursor Cloud relay
    copilotCommentsAfter.push({
      id: 100,
      user: { login: "Copilot", type: "Bot" },
      body: `@ask[${cursor.id}]: Migration PR looks good from Copilot!`,
      created_at: new Date().toISOString(),
    });
    fs.writeFileSync(commentsFile, JSON.stringify(copilotCommentsAfter));
    await fetch(`${baseUrl}/api/cloud/sync`, { method: "POST" });
    assert.ok(conversations.bc_123.some((m) => m.text.includes("Migration PR looks good from Copilot!")));

    // Send follow-ups to both cloud sprites
    const copilotReply = await (
      await fetch(`${baseUrl}/api/agents/${copilot.id}/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "Ship it" }),
      })
    ).json();
    assert.ok(copilotReply.messages.some((m) => m.text === "Ship it"));

    const cursorReply = await (
      await fetch(`${baseUrl}/api/agents/${cursor.id}/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "Add a unit test" }),
      })
    ).json();
    assert.ok(cursorReply.messages.some((m) => m.text === "Add a unit test"));

    // Repo & branch dropdown endpoints
    const { repos } = await (await fetch(`${baseUrl}/api/cloud/repos`)).json();
    assert.ok(repos.some((r) => r.fullName === "acme-org/demo"));
    const { branches } = await (await fetch(`${baseUrl}/api/cloud/branches?repo=acme-org/demo`)).json();
    assert.deepEqual(branches, ["main", "feat/test"]);

    // Launch a new Cursor Cloud agent directly from Studio
    const launchedCursor = await (
      await fetch(`${baseUrl}/api/cloud/launch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source: "cursor",
          repo: "acme-org/demo",
          ref: "main",
          createNewBranch: true,
          newBranchName: "feat/health-check",
          prompt: "Add health check endpoint",
        }),
      })
    ).json();
    assert.equal(launchedCursor.ok, true);
    assert.equal(launchedCursor.agent.kind, "cloud");
    assert.equal(launchedCursor.agent.cloudSource, "cursor");
    assert.equal(launchedCursor.agent.cloudMeta.branch, "feat/health-check");

    // Launch a new Copilot Coding Agent task directly via gh agent-task create (no issue created)
    const launchedCopilot = await (
      await fetch(`${baseUrl}/api/cloud/launch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source: "copilot",
          repo: "acme-org/demo",
          ref: "main",
          prompt: "Fix typo in README",
        }),
      })
    ).json();
    assert.equal(launchedCopilot.ok, true);
    assert.equal(launchedCopilot.url, "https://github.com/acme-org/demo/pull/88");

    // Disabling both sources removes the cloud sprites
    const disableRes = await (
      await fetch(`${baseUrl}/api/cloud/settings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ copilotEnabled: false, cursorEnabled: false }),
      })
    ).json();
    assert.equal(disableRes.count, 0);
  } finally {
    proc.kill("SIGTERM");
    cursorSrv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
