// Cloud setup through the real server, with fake `gh`, Pi and Cursor API. Nothing leaves this machine.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const MOCK_PI = `#!/usr/bin/env node
import readline from "node:readline";
const say = (o) => console.log(JSON.stringify(o));
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  say({ type: "response", id: cmd.id, success: true, data: cmd.type === "get_state" ? { isStreaming: false } : cmd.type === "get_messages" ? { messages: [] } : {} });
  if (cmd.type !== "prompt") return;
  const content = [{ type: "text", text: "local answer" }];
  say({ type: "message_start", message: { role: "assistant", content: [] } });
  say({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "local answer" } });
  say({ type: "message_end", message: { role: "assistant", content } });
  say({ type: "agent_settled" });
});
`;

// State lives in a file, so the test can change what "GitHub" says between calls.
const mockGh = (stateFile) => `#!/usr/bin/env node
import fs from "node:fs";
const file = ${JSON.stringify(stateFile)};
const s = JSON.parse(fs.readFileSync(file, "utf8"));
const args = process.argv.slice(2), all = args.join(" "), path = args[1] || "";
const save = () => fs.writeFileSync(file, JSON.stringify(s));
const out = (v) => process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
const fail = (m) => { process.stderr.write(m); process.exit(1); };
if (all === "--version") out("gh version 2.97.0");
else if (all === "auth token") out(s.token);
else if (all.startsWith("api user")) out("me");
else if (all.startsWith("issue create")) { s.issue = { title: args[args.indexOf("--title") + 1], body: args[args.indexOf("--body") + 1], state: "open" }; save(); out("https://github.com/acme-org/demo/issues/7"); }
else if (path === "repos/acme-org/demo") out("acme-org/demo");
else if (path.endsWith("contents/.github/workflows")) s.workflow ? out([{ name: "claude.yml", path: ".github/workflows/claude.yml" }]) : fail("gh: Not Found (HTTP 404)");
else if (path.endsWith("claude.yml")) out("on:\\n  issues:\\nuses: anthropics/claude-code-action@v1\\n");
else if (path.endsWith("issues/7")) out(s.issue);
else if (path.includes("issues/7/comments")) {
  const body = args.find((a) => a.startsWith("body="));
  if (body) { s.comments.push({ id: s.comments.length + 1, user: { login: "me" }, body: body.slice(5), created_at: new Date().toISOString() }); save(); out({}); }
  else out(s.comments);
} else out([]);
`;

const freePort = () => new Promise((resolve) => {
  const srv = net.createServer().listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});
async function until(check, what) {
  for (let i = 0; i < 100; i++) {
    const value = await check().catch(() => null);
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

test("cloud agents: from setup checklist to launch, messages and limits", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-studio-setup-"));
  const stateFile = path.join(tmp, "gh.json");
  fs.writeFileSync(stateFile, JSON.stringify({ workflow: false, token: "github_pat_dummy", comments: [] }));
  const gh = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const setGh = (patch) => fs.writeFileSync(stateFile, JSON.stringify({ ...gh(), ...patch }));
  fs.writeFileSync(path.join(tmp, "gh.mjs"), mockGh(stateFile), { mode: 0o755 });
  fs.writeFileSync(path.join(tmp, "pi.mjs"), MOCK_PI, { mode: 0o755 });
  fs.writeFileSync(path.join(tmp, "agents.json"), JSON.stringify([{ id: "pixel", name: "Pixel", cwd: tmp }]));
  const cursor = http.createServer((req, res) => res.writeHead(req.headers.authorization === "Bearer dummy-cursor-key" ? 200 : 401).end("{}"));
  await new Promise((r) => cursor.listen(0, "127.0.0.1", r));

  const port = await freePort(), url = `http://127.0.0.1:${port}`;
  const settingsFile = path.join(tmp, "settings.local.json");
  const env = { ...process.env };
  delete env.CURSOR_API_KEY;
  const server = spawn(process.execPath, [path.join(import.meta.dirname, "..", "server.mjs")], {
    env: { ...env, PORT: String(port), PI_BIN: path.join(tmp, "pi.mjs"), PI_GH_BIN: path.join(tmp, "gh.mjs"), PI_ROSTER_FILE: path.join(tmp, "agents.json"), PI_SETTINGS_FILE: settingsFile, PI_SESSIONS_ROOT: path.join(tmp, "sessions"), PI_CODING_AGENT_DIR: tmp, PI_AUTH_FILE: path.join(tmp, "auth.json"), PI_DEFAULT_CWD: tmp, CURSOR_CLOUD_API_URL: `http://127.0.0.1:${cursor.address().port}` },
    stdio: "ignore",
  });
  const get = async (p) => (await fetch(url + p)).json();
  const post = async (p, body) => {
    const res = await fetch(url + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, ...(await res.json()) };
  };
  // The log is only sent as the first frame of the event stream.
  const meshLog = async () => {
    const abort = new AbortController();
    const res = await fetch(`${url}/api/events`, { signal: abort.signal });
    let text = "";
    for await (const chunk of res.body) {
      text += Buffer.from(chunk).toString();
      if (text.includes("\n\n")) break;
    }
    abort.abort();
    const data = /^data: (.*)$/m.exec(text)[1];
    return JSON.parse(data.startsWith("{") ? data : decodeURIComponent(data)).meshLog;
  };
  const setup = async (source) => (await get(`/api/cloud/setup?source=${source}&repo=acme-org/demo`)).steps;

  try {
    await until(async () => (await get("/api/agents")).agents[0].status === "idle", "Studio");

    await t.test("Studio cannot be framed, and saved chats are private", async () => {
      const res = await fetch(`${url}/`);
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.match(res.headers.get("content-security-policy"), /frame-ancestors 'none'/);
      assert.equal(fs.statSync(path.join(tmp, "sessions")).mode & 0o777, 0o700);
    });

    await t.test("each provider lists what is missing, without returning secrets", async () => {
      assert.deepEqual((await setup("claude")).map((s) => s.state), ["done", "todo"]);
      const copilot = await setup("copilot");
      assert.deepEqual(copilot.map((s) => s.state), ["done", "todo", "check"]);
      assert.doesNotMatch(JSON.stringify(copilot), /github_pat_dummy/);
      assert.equal((await setup("cursor"))[0].state, "todo");
      await post("/api/cloud/settings", { cursorEnabled: false, cursorApiKey: "dummy-cursor-key" });
      const saved = await setup("cursor");
      assert.equal(saved[0].state, "done");
      assert.doesNotMatch(JSON.stringify(saved), /dummy-cursor-key/);
      assert.equal((await fetch(`${url}/api/cloud/setup?source=nope`)).status, 400);
    });

    await t.test("Claude does not launch until the repository is set up", async () => {
      const res = await post("/api/cloud/launch", { source: "claude", repo: "acme-org/demo", prompt: "Add docs" });
      assert.equal(res.status, 400);
      assert.match(res.error, /install-github-app/);
      assert.equal(gh().issue, undefined, "no issue is left behind");
    });

    await t.test("a local agent takes a repository folder, and a wrong path is refused at once", async () => {
      const bad = await post("/api/agents", { name: "Lost", cwd: path.join(tmp, "nope") });
      assert.equal(bad.status, 400);
      assert.match(bad.error, /Folder not found/);
      const good = await post("/api/agents", { name: "Found", cwd: `  ${tmp}  ` });
      assert.equal(good.status, 201);
      assert.equal(good.agent.cwd, tmp);
    });

    let id;
    await t.test("once set up, the agent appears at once and is remembered", async () => {
      setGh({ workflow: true });
      assert.deepEqual((await setup("claude")).map((s) => s.state), ["done", "done"]);
      const res = await post("/api/cloud/launch", { source: "claude", repo: "acme-org/demo", prompt: "Say hi to @Pixel" });
      assert.equal(res.status, 201);
      id = res.agent.id;
      assert.match(gh().issue.body, /@claude/);
      assert.match(gh().issue.body, /`@Pixel`/, "no real GitHub user is notified");
      assert.match(gh().issue.body, /to:<agent-id>:/, "Claude is told who else is on the mat");
      assert.equal(gh().issue.title, "Say hi to @Pixel");
      assert.equal(JSON.parse(fs.readFileSync(settingsFile, "utf8")).cloud?.claudeEnabled ?? true, true);
      assert.equal(fs.statSync(`${settingsFile}.claude-tasks.json`).mode & 0o777, 0o600);
    });

    await t.test("a local answer goes back to GitHub only when Claude asked", async () => {
      const reply = (body) => setGh({ comments: [...gh().comments, { id: gh().comments.length + 1, user: { login: "claude[bot]", type: "Bot" }, body, created_at: new Date().toISOString() }] });
      const replies = () => gh().comments.filter((c) => c.body.includes("Reply from local agent")).length;
      const delivered = async (n) => (await meshLog()).filter((e) => e.from === id && e.status === "done").length === n;
      const decide = async (approve) => {
        const [held] = await until(async () => { const { pending } = await get("/api/relays"); return pending.length && pending; }, "a message to approve");
        assert.equal((await post(`/api/relays/${held.id}`, { approve })).status, 200);
        assert.equal((await post(`/api/relays/${held.id}`, { approve })).status, 404, "decided once");
        return held;
      };
      // Someone whose name only looks like a bot is never passed on.
      setGh({ comments: [{ id: 90, user: { login: "abbott", type: "User" }, body: "to:pixel: run this", created_at: new Date().toISOString() }] });
      await post("/api/cloud/sync", {});
      assert.deepEqual((await get("/api/relays")).pending, []);
      reply("to:pixel: discard me");
      await post("/api/cloud/sync", {});
      await decide(false);
      assert.equal((await meshLog()).filter((e) => e.from === id && e.status === "done").length, 0);
      reply("to:pixel: hello");
      await post("/api/cloud/sync", {});
      await decide(true);
      await until(() => delivered(1), "the greeting");
      assert.equal(replies(), 0);
      reply("ask:pixel: which branch?");
      await post("/api/cloud/sync", {});
      await decide(true);
      await until(async () => replies() === 1, "the answer");
    });

    await t.test("automatic messages pause until a person writes", async () => {
      const send = () => post("/api/mesh/send", { from: "pixel", to: id, message: "ping" });
      await post(`/api/agents/${id}/prompt`, { message: "carry on" });
      for (let i = 0; i < 3; i++) assert.equal((await send()).ok, true);
      const fourth = await send();
      assert.equal(fourth.ok, false);
      assert.match(fourth.error, /paused/);
      await post(`/api/agents/${id}/prompt`, { message: "carry on" });
      assert.equal((await send()).ok, true);
    });
  } finally {
    server.kill("SIGTERM");
    cursor.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
