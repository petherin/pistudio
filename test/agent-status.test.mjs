// Stop, forks, retries, compaction, reused names, and the page around them. Uses the real server, a fake Pi and headless Chrome.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { takeQueued } from "../lib/rpc-parser.mjs";

const CHROME = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && fs.existsSync(p));

// Records each launch and command. A prompt starting "events:" plays back the JSON events after it.
const MOCK_PI = `#!/usr/bin/env node
const fs = require("fs"), path = require("path"), args = process.argv.slice(2);
if (args[0] !== "--mode") process.exit(0);
const log = (o) => fs.appendFileSync(process.env.PI_CODING_AGENT_DIR + "/log.jsonl", JSON.stringify(o) + "\\n");
log({ args });
const say = (o) => console.log(JSON.stringify(o));
const sessionFile = path.join(args[args.indexOf("--session-dir") + 1], "new.jsonl");
let steering = [], followUp = [], messages = [{ role: "user", content: "old question" }, { role: "assistant", content: [{ type: "text", text: "old answer" }] }];
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  log({ cmd: cmd.type });
  let data = {};
  if (cmd.type === "get_state") data = { sessionFile };
  if (cmd.type === "get_available_models") data = { models: [] };
  if (cmd.type === "get_commands") data = { commands: [] };
  if (cmd.type === "get_messages") data = { messages };
  if (cmd.type === "steer") steering.push(cmd.message);
  if (cmd.type === "follow_up") followUp.push(cmd.message);
  if (cmd.type === "clear_queue") { data = { steering, followUp }; steering = []; followUp = []; }
  if (cmd.type === "fork") { messages = [{ role: "user", content: "kept question" }]; data = { text: "message to edit", cancelled: false }; }
  say({ type: "response", id: cmd.id, command: cmd.type, success: true, data });
  if (cmd.type === "prompt" && cmd.message.startsWith("events:")) for (const e of JSON.parse(cmd.message.slice(7))) say(e);
});
`;

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
async function until(check, what) {
  for (let i = 0; i < 100; i++) {
    const value = await Promise.resolve().then(check).catch(() => null);
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function studio(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-studio-status-"));
  fs.writeFileSync(path.join(tmp, "pi"), MOCK_PI, { mode: 0o755 });
  fs.writeFileSync(path.join(tmp, "agents.json"), JSON.stringify([{ id: "scout", name: "Scout", x: 200, y: 200 }, { id: "pixel", name: "Pixel", x: 460, y: 200 }]));
  const url = `http://127.0.0.1:${await freePort()}`;
  const server = spawn(process.execPath, [path.join(import.meta.dirname, "..", "server.mjs")], {
    env: { ...process.env, PORT: new URL(url).port, PI_BIN: path.join(tmp, "pi"), PI_ROSTER_FILE: path.join(tmp, "agents.json"), PI_SETTINGS_FILE: path.join(tmp, "settings.json"), PI_SESSIONS_ROOT: path.join(tmp, "sessions"), PI_CODING_AGENT_DIR: tmp, PI_AUTH_FILE: path.join(tmp, "auth.json"), PI_DEFAULT_CWD: tmp },
    stdio: "ignore",
  });
  t.after(async () => {
    server.kill();
    await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  });
  const call = async (route, body, method = body ? "POST" : "GET") => {
    const res = await fetch(url + route, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
    return res.json();
  };
  const agent = async (id = "scout") => (await call("/api/agents")).agents.find((a) => a.id === id);
  await until(async () => (await agent()).status === "idle", "Studio");
  return {
    tmp, url, call, agent,
    log: () => fs.readFileSync(path.join(tmp, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)),
    play: (...events) => call("/api/agents/scout/prompt", { message: `events:${JSON.stringify(events)}` }),
  };
}

const failedRun = (willRetry) => [
  { type: "agent_start" },
  { type: "message_start", message: { role: "assistant" } },
  { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "529 overloaded" } },
  { type: "agent_end", willRetry },
];

test("queued messages come back as typed, and delivered ones stay", () => {
  const user = (from, text) => ({ role: "user", from, text });
  const chat = [user("You", "go"), user("You (steer)", "same"), user("You (steer)", "same"), user("You (follow_up)", "look [+2 image(s)]"), user("You (steer)", "/review now")];
  const out = takeQueued(chat, ["same", "expanded review text", "look"]);
  assert.deepEqual(out.messages, chat.slice(0, 2));
  assert.equal(out.text, "same\n\n/review now\n\nlook");
  assert.equal(out.images, 2);
});

test("Stop, retries, compaction and forks through the server", async (t) => {
  const { call, agent, log, play } = await studio(t);
  const sees = (status, activity) => until(async () => { const a = await agent(); return a.status === status && a.activity === activity && a; }, `${status}: ${activity}`);

  await play({ type: "agent_start" });
  await sees("thinking", "Thinking...");
  await call("/api/agents/scout/prompt", { message: "change direction", mode: "steer" });
  await call("/api/agents/scout/prompt", { message: "then summarise", mode: "follow_up" });
  const { restored } = await call("/api/agents/scout/abort", {});
  assert.equal(restored.text, "change direction\n\nthen summarise");
  const order = log().map((l) => l.cmd).filter((c) => c === "clear_queue" || c === "abort");
  assert.deepEqual(order, ["clear_queue", "abort"], "anything still queued would run after the abort");
  assert.equal((await agent()).activity, "Aborted");
  assert.doesNotMatch(JSON.stringify((await call("/api/agents/scout")).messages), /change direction|then summarise/);

  await play(...failedRun(true), { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "529 overloaded" });
  assert.equal((await sees("thinking", "Retrying (1 of 3)")).lastError, null);
  await play(...failedRun(false), { type: "auto_retry_end", success: false, attempt: 3, finalError: "still overloaded" }, { type: "agent_settled" });
  assert.match((await sees("error", "Error")).lastError, /overloaded/);

  await play({ type: "compaction_start", reason: "manual" });
  assert.equal((await sees("thinking", "Compacting context")).compacting, true);

  const fork = await call("/api/agents/scout/fork", { entryId: "e1" });
  assert.equal(fork.data.text, "message to edit");
  assert.deepEqual((await call("/api/agents/scout")).messages.map((m) => m.text), ["kept question"]);
});

test("a reused name can start a new chat, and keeps it after a restart", async (t) => {
  const { tmp, call, log } = await studio(t);
  const dir = path.join(tmp, "sessions", "mira");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "old.jsonl"), "{}\n");
  assert.equal((await call("/api/saved-chats?name=Mira")).count, 1);
  assert.equal((await call("/api/saved-chats?name=Nobody")).count, 0);

  const launches = () => log().filter((l) => l.args?.includes(dir)).map((l) => l.args.includes("--continue"));
  const ready = (n) => until(async () => launches().length === n && (await call("/api/agents")).agents.find((a) => a.id === "mira")?.sessionFile, `launch ${n}`);
  await call("/api/agents", { name: "Mira", startFresh: true });
  await ready(1);
  await until(async () => (await call("/api/agents")).agents.find((a) => a.id === "mira").status === "idle", "Mira");
  await call("/api/agents/mira/restart", {});
  await ready(2);
  assert.deepEqual(launches(), [false, false], "nothing was said yet, so the old chat must not come back");
  fs.writeFileSync(path.join(dir, "new.jsonl"), "{}\n");
  await call("/api/agents/mira/restart", {});
  await ready(3);
  assert.deepEqual(launches(), [false, false, true]);
});

test("the page: drafts, shortcuts, diffs, copying and errors", { skip: CHROME ? false : "Chrome is not installed" }, async (t) => {
  const { tmp, url, agent } = await studio(t);
  const chrome = spawn(CHROME, ["--headless=new", "--window-size=1280,900", "--remote-debugging-port=0", `--user-data-dir=${path.join(tmp, "chrome")}`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  t.after(async () => { const gone = new Promise((r) => chrome.once("exit", r)); chrome.kill(); await gone; });
  let out = "", seq = 0, sessionId;
  chrome.stderr.on("data", (d) => (out += d));
  const ws = new WebSocket(await until(() => out.match(/DevTools listening on (ws:\S+)/)?.[1], "Chrome"));
  await new Promise((r) => (ws.onopen = r));
  const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); pending.get(m.id)?.(m); pending.delete(m.id); };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++seq, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)));
    ws.send(JSON.stringify({ id: seq, method, params, sessionId }));
  });
  const { targetId } = await send("Target.createTarget", { url });
  ({ sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));
  const run = async (expression) => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  const key = (k, code, modifiers = 0) => send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, modifiers, windowsVirtualKeyCode: k === "Escape" ? 27 : k.charCodeAt(0) });
  const emit = (event, data) => run(`es.dispatchEvent(new MessageEvent(${JSON.stringify(event)}, { data: encodeURIComponent(${JSON.stringify(JSON.stringify(data))}) }))`);
  const shot = async (name) => {
    if (!process.env.STUDIO_SHOTS) return;
    await new Promise((r) => setTimeout(r, 500));
    fs.writeFileSync(path.join(process.env.STUDIO_SHOTS, `${name}.png`), Buffer.from((await send("Page.captureScreenshot")).data, "base64"));
  };
  const connected = () => until(() => run("!!state.connected"), "the page");
  await connected();

  const mod = (await run("isMac")) ? 2 : 1;
  await key("2", "Digit2", mod);
  assert.equal(await run("state.selectedId"), "pixel");
  await key("1", "Digit1", mod);
  await until(() => run(`state.selectedId === "scout" && state.loaded.has("scout")`), "Scout's chat");

  await run(`promptEl.focus()`);
  await send("Input.insertText", { text: "half a thought" });
  await key("2", "Digit2", mod);
  assert.equal(await run("promptEl.value"), "", "a draft belongs to one agent");
  await run("location.reload()");
  await new Promise((r) => setTimeout(r, 500));
  await connected();
  await run(`selectAgent("scout")`);
  assert.equal(await run("promptEl.value"), "half a thought");
  await run(`returnToDraft("scout", "queued text")`);
  assert.equal(await run("promptEl.value"), "queued text\n\nhalf a thought");

  await emit("chat_message", { agentId: "scout", message: { id: "m1", role: "assistant", ts: 1, parts: [
    { type: "tool", id: "t1", name: "edit", done: true, output: "ok", args: { path: "a.txt", edits: [{ oldText: "one\ntwo\nthree", newText: "one\n<2>\nthree" }] } },
    { type: "tool", id: "t2", name: "bash", done: true, output: "ok", args: { command: "echo a\necho b", timeout: null } },
    { type: "text", text: "All **done**." },
  ] } });
  // The message joins the saved reply above it, as one turn.
  await run(`(() => { const mid = [...document.querySelectorAll(".msg.assistant")].at(-1).dataset.mid; for (const k of [mid, "m1:0", "m1:1"]) state.expanded.set(k, true); renderMessages(); })()`);
  assert.deepEqual(await run(`[...document.querySelectorAll(".diff span")].map((s) => s.className + "|" + s.textContent)`), ["same|  one", "del|- two", "add|+ <2>", "same|  three"]);
  assert.equal(await run(`[...document.querySelectorAll(".tool-detail pre")].some((p) => p.textContent === "echo a\\necho b")`), true);
  await run(`navigator.clipboard.writeText = async (t) => { window.copied = t; }; document.querySelector(".copy-reply").click()`);
  assert.equal(await run("window.copied"), "All **done**.");

  await run(`report(new Error("Something broke"))`);
  assert.equal(await run(`document.querySelector(".toast.error").getAttribute("role")`), "alert");
  await shot("chat");
  await run(`document.querySelector(".toast.error button").click()`);
  assert.equal(await run(`document.querySelectorAll(".toast").length`), 0);

  await emit("agent_update", { ...(await agent()), status: "thinking", activity: "Compacting context", compacting: true });
  assert.equal(await run(`$("btn-steer").disabled && $("btn-followup").disabled`), true, "Pi refuses messages while it compacts");
  await run(`$("pop-agent").showPopover()`);
  await shot("menu");
  await key("Escape", "Escape");
  assert.equal(await run("state.selectedId"), "scout", "the first Esc closes the menu, not the chat");
  await run(`$("pop-agent").hidePopover?.(); promptEl.focus()`).catch(() => {});
  await key("Escape", "Escape");
  assert.equal(await run("state.selectedId"), null);

  fs.mkdirSync(path.join(tmp, "sessions", "mira"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "sessions", "mira", "old.jsonl"), "{}\n");
  await run(`openAdd(); $("new-name").value = "Mira"; $("form-add").requestSubmit()`);
  await until(() => run(`!$("wrap-saved-chat").hidden && /saved chat/.test($("new-error").textContent)`), "the saved chat question");
  assert.equal(await agent("mira"), undefined, "nothing is added until the person has seen the choice");
  await shot("add");
  await run(`setAddMode("cloud"); $("cloud-setup").open = true`);
  await until(() => run(`document.querySelectorAll("#cloud-setup-steps li").length`), "the setup list");
  await shot("cloud");
  await run(`$("dlg-add").close(); $("btn-cloud").click()`);
  await shot("settings");
  ws.close();
});
