// Records docs/demo.gif, the walkthrough in the README: node scripts/record-demo.mjs
//
// The page, server and agent-to-agent messages are real. Only Pi is replaced, by the scripted replies below, so a
// recording needs no model and shows nobody's agents, chats or tracker. Needs Google Chrome, and Docker for ffmpeg.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import readline from "node:readline";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.join(path.dirname(SELF), "..");
const OUT = path.join(ROOT, "docs", "demo.gif");
const FFMPEG_IMAGE = "mwader/static-ffmpeg:7.1.1";
const CHROME = process.env.CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PROJECT = "/tmp/storefront"; // Shown in the chat header, so it needs a readable name
const VIEW = { width: 1100, height: 820 }; // Tall enough to keep captions clear of the Add agent dialog
const FPS = 12;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- The stand-in for Pi ---------- */

const MODELS = [
  { provider: "github-copilot", id: "gpt-6.1-sol", name: "GPT-6.1 Sol", reasoning: true },
  { provider: "github-copilot", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true },
  { provider: "cursor", id: "claude-opus-5-6-xhigh", name: "Opus 5.6", reasoning: true },
  { provider: "cursor", id: "composer-2.5", name: "Composer 2.5", reasoning: true },
];
const COMMANDS = [
  { name: "cursor-sync-models", description: "Sync Cursor models" },
  { name: "review", description: "Review the changes on this branch" },
  { name: "skill:release-notes", description: "Draft release notes from merged pull requests" },
  { name: "skill:write-tests", description: "Add tests for the code that changed" },
];

const TURNS = {
  async "Why do discount codes"(t) {
    await t.think("Start where a code is applied, then follow it through to the total.");
    await t.tool("grep", { pattern: "applyDiscount", path: "src" }, "src/checkout.js:41\nsrc/discounts.js:12", 700);
    await t.say("Found the checkout path. Checking how codes are compared.");
    await t.tool("read", { path: "src/discounts.js" }, "export function applyDiscount(input, codes) {\n  return codes.find((c) => c.code === input);\n}", 600);
    await t.tool("bash", { command: "npm test -- discounts" }, "1 failing: accepts a code typed in lower case", 900, true);
    await t.say("**Found it.** Codes are stored in upper case but compared exactly as typed, so `save10` never matches `SAVE10`.\n\n```js\nconst code = input.trim().toUpperCase();\n```\n\nThat line in `src/discounts.js` fixes it.");
  },
  async "Ask Reviewer"(t) {
    await t.think("Reviewer can check this before I change anything.");
    const message = "I plan to trim and upper-case discount codes in src/discounts.js. Anything I have missed?";
    const reply = await t.tool("message_agent", { to: "reviewer", message }, async () => {
      const res = await fetch(`${process.env.PI_MESH_URL}/api/mesh/send`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: "scout", to: "reviewer", message }),
      });
      return (await res.json()).reply;
    });
    if (!reply) throw new Error("Reviewer did not reply");
    await t.say("Reviewer agrees with the fix and spotted a gap: **an empty code would crash checkout**. I can fix both.");
  },
  async "[Message from agent"(t) {
    await t.think("What happens when nothing is typed?");
    await t.tool("read", { path: "src/discounts.js" }, "export function applyDiscount(input, codes) { … }", 900);
    await t.say("The fix is right. One gap: if no code is entered, `input` is undefined and `trim()` throws.");
  },
  async "Fix both"(t) {
    await t.think("This changes checkout, so check before editing.");
    await t.ask({ method: "select", title: "Edit src/discounts.js?", message: "Normalise codes and ignore empty ones.", options: ["Edit and run the tests", "Show me the diff first"] });
    await t.tool("edit", { path: "src/discounts.js" }, "Edited src/discounts.js", 600);
    await t.tool("bash", { command: "npm test" }, "14 passing", 1000);
    await t.say("Both fixes are in, and **all 14 tests pass**.");
  },
};

function runAsPi() {
  const args = process.argv.slice(3);
  if (args[0] === "auth") return console.log(JSON.stringify({ status: "not_ready" }));
  const emit = (record) => console.log(JSON.stringify(record));
  const answers = new Map();
  let model = MODELS.find((m) => m.id === args[args.indexOf("--model") + 1]) || MODELS[0];
  let tokens = 0, seq = 0;

  async function runTurn(text) {
    let parts = null;
    const open = () => { if (!parts) { parts = []; emit({ type: "message_start", message: { role: "assistant" } }); } };
    const close = (stopReason) => { if (parts) emit({ type: "message_end", message: { role: "assistant", content: parts, stopReason } }); parts = null; };
    const stream = async (type, key, value) => {
      open();
      const contentIndex = parts.push({ type, [key]: "" }) - 1;
      for (const delta of value.match(/\S+\s*/g)) {
        parts[contentIndex][key] += delta;
        emit({ type: "message_update", assistantMessageEvent: { type: `${type}_delta`, contentIndex, delta } });
        await sleep(45);
      }
    };
    emit({ type: "agent_start" });
    await sleep(350);
    const turn = Object.entries(TURNS).find(([start]) => text.startsWith(start))?.[1];
    if (!turn) throw new Error(`No scripted reply for: ${text}`);
    await turn({
      think: (value) => stream("thinking", "thinking", value),
      say: (value) => stream("text", "text", value),
      async tool(toolName, toolArgs, result, ms = 0, isError = false) {
        const toolCallId = `call-${++seq}`;
        open();
        parts.push({ type: "toolCall", id: toolCallId, name: toolName, arguments: toolArgs });
        close("toolUse");
        emit({ type: "tool_execution_start", toolCallId, toolName, args: toolArgs });
        await sleep(ms);
        const output = typeof result === "function" ? await result() : result;
        emit({ type: "tool_execution_end", toolCallId, toolName, isError, result: { content: [{ type: "text", text: output || "" }] } });
        await sleep(250);
        return output;
      },
      ask(request) {
        const id = `question-${++seq}`;
        emit({ type: "extension_ui_request", id, ...request });
        return new Promise((resolve) => answers.set(id, resolve));
      },
    });
    close("stop");
    tokens += 6400;
    emit({ type: "agent_end" });
    emit({ type: "agent_settled" });
  }

  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const rec = JSON.parse(line);
    if (rec.type === "extension_ui_response") return answers.get(rec.id)?.(rec);
    if (rec.type === "set_model") model = MODELS.find((m) => m.id === rec.modelId) || model;
    const synced = rec.message === "/cursor-sync-models";
    const data = {
      get_state: { model, thinkingLevel: "medium", steeringMode: "one-at-a-time", followUpMode: "one-at-a-time" },
      get_available_models: { models: MODELS },
      get_commands: { commands: COMMANDS },
      get_messages: { messages: [] },
      get_session_stats: { tokens: { total: tokens }, cost: tokens * 0.000004, contextUsage: { tokens, contextWindow: 200000, percent: tokens / 2000 } },
      set_model: model,
      prompt: { disposition: synced ? "handled" : "started" },
    }[rec.type] || {};
    emit({ id: rec.id, type: "response", command: rec.type, success: true, data });
    if (rec.type === "prompt" && !synced) runTurn(rec.message).catch((err) => { console.error(err); process.exit(1); });
  });
}

/* ---------- The recording ---------- */

const TRACKER = `# Storefront work

**Last updated:** Today, 10:40

## Resume here

1. **SHOP-142**: release the discount code fix once it is reviewed.
2. **SHOP-138**: waiting for the new address form designs.

## Summary board

| Ticket | Work | Status | Next step |
| --- | --- | --- | --- |
| SHOP-142 | Discount codes rejected | In review | Merge and release |
| SHOP-138 | Address form redesign | Blocked | Chase designs |
| SHOP-131 | Faster product search | Done | None |
`;

// Headless Chrome draws no pointer. This one sits in the top layer, and returns to the front when a dialog or menu opens.
const OVERLAY = `addEventListener("DOMContentLoaded", () => {
  const layer = document.createElement("div");
  layer.popover = "manual";
  layer.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;max-width:none;max-height:none;margin:0;padding:0;border:0;background:none;overflow:hidden;pointer-events:none";
  layer.innerHTML = '<div id="demo-caption" style="position:absolute;top:9px;left:50%;transform:translateX(-50%);padding:7px 16px;border-radius:99px;background:#ffd84d;color:#1c1a12;font:600 15px/1.35 system-ui;white-space:nowrap;box-shadow:0 2px 10px #0006;opacity:0;transition:opacity .2s"></div>'
    + '<div id="demo-ring" style="position:absolute;width:34px;height:34px;margin:-17px;border-radius:50%;border:3px solid #ffd84d;opacity:0"></div>'
    + '<svg id="demo-pointer" width="24" height="24" viewBox="0 0 24 24" style="position:absolute;left:0;top:0"><path d="M4 2v17l4.6-4.3 3 6.8 3-1.3-3-6.7H18z" fill="#fff" stroke="#111" stroke-width="1.5" stroke-linejoin="round"/></svg>';
  document.body.append(layer);
  const front = () => { if (layer.matches(":popover-open")) layer.hidePopover(); layer.showPopover(); };
  front();
  document.addEventListener("toggle", (e) => { if (e.target !== layer) front(); }, true);
  const pointer = document.getElementById("demo-pointer"), ring = document.getElementById("demo-ring");
  addEventListener("mousemove", (e) => { pointer.style.transform = "translate(" + (e.clientX - 4) + "px," + (e.clientY - 2) + "px)"; }, true);
  addEventListener("mousedown", (e) => {
    ring.style.left = e.clientX + "px"; ring.style.top = e.clientY + "px";
    ring.animate([{ opacity: 1, transform: "scale(.4)" }, { opacity: 0, transform: "scale(1.3)" }], 450);
  }, true);
});`;

async function until(check, what, tries = 200) {
  for (let i = 0; i < tries; i++) {
    const value = await Promise.resolve().then(check).catch(() => null);
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function openPage(chrome, framesDir) {
  let log = "";
  chrome.stderr.on("data", (d) => (log += d));
  const ws = new WebSocket(await until(() => log.match(/DevTools listening on (ws:\S+)/)?.[1], "Chrome"));
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const pending = new Map(), frames = [];
  let seq = 0, sessionId;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++seq, { resolve, reject });
    ws.send(JSON.stringify({ id: seq, method, params, sessionId }));
  });
  ws.onmessage = (e) => {
    const { id, result, error, method, params } = JSON.parse(e.data);
    if (method === "Page.screencastFrame") {
      const file = `${String(frames.length).padStart(5, "0")}.png`;
      fs.writeFileSync(path.join(framesDir, file), Buffer.from(params.data, "base64"));
      frames.push({ file, at: params.metadata.timestamp });
      send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
    }
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (error) p.reject(new Error(error.message)); else p.resolve(result);
  };
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  ({ sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { ...VIEW, deviceScaleFactor: 1, mobile: false });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: OVERLAY });

  const run = async (expression) => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  let at = { x: VIEW.width * 0.45, y: VIEW.height * 0.75 };
  const mouse = (type, extra) => send("Input.dispatchMouseEvent", { type, ...at, ...extra });
  const press = async (key, code, text) => {
    for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code, text: type === "keyDown" ? text : undefined });
  };
  /** Glides to an element, optionally the one containing some text. */
  const move = async (selector, text = "") => {
    const find = `[...document.querySelectorAll(${JSON.stringify(selector)})].find((el) => el.textContent.includes(${JSON.stringify(text)}) && el.getClientRects().length)`;
    const to = await until(() => run(`(() => { const r = ${find}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`), selector);
    const from = at, steps = Math.round(14 + Math.hypot(to.x - from.x, to.y - from.y) / 40);
    for (let i = 1; i <= steps; i++) {
      const k = i / steps, ease = k * k * (3 - 2 * k);
      at = { x: from.x + (to.x - from.x) * ease, y: from.y + (to.y - from.y) * ease };
      await mouse("mouseMoved");
      await sleep(16);
    }
  };
  return {
    run, press, move, frames, send,
    async click(selector, text) {
      await move(selector, text);
      await sleep(140);
      await mouse("mousePressed", { button: "left", clickCount: 1 });
      await mouse("mouseReleased", { button: "left", clickCount: 1 });
      await sleep(260);
    },
    async type(text, delay = 32) {
      for (const char of text) { await send("Input.insertText", { text: char }); await sleep(delay); }
      await sleep(200);
    },
    enter: () => press("Enter", 13, "\r"),
    caption: (text) => run(`(() => { const c = document.getElementById("demo-caption"); c.textContent = ${JSON.stringify(text)}; c.style.opacity = 1; })()`),
    close: () => ws.close(),
  };
}

async function perform(page) {
  const { run, click, move, type, enter, press, caption } = page;
  const idle = (id) => until(() => run(`state.agents.get("${id}")?.status === "idle"`), `${id} to finish`, 400);
  const ask = async (text) => { await click("#prompt-input"); await type(text); await enter(); };
  const addAgent = async (open, { name, role, avatar, color, search, model }) => {
    await click(open);
    await type(name);
    await click("#new-role");
    await type(role);
    await click(`#new-avatar-grid [data-aid="${avatar}"]`);
    await click(`#new-swatches [data-c="${color}"]`);
    await click("#btn-new-model");
    await until(() => run(`document.querySelectorAll("#new-model-list .pop-item").length > 1`), "the model list");
    await type(search, 60);
    await click("#new-model-list .pop-item", model);
    await sleep(300);
    await click("#btn-create-agent");
  };

  await caption("Each agent is its own Pi process");
  await sleep(1300);
  await caption("Pick a character, colour and model");
  await addAgent("#btn-add-first", { name: "Scout", role: "Code explorer", avatar: "fox", color: "#f59e0b", search: "sol", model: "gpt-6.1-sol" });
  await idle("scout");
  await caption("Add another, on a different model");
  await addAgent("#btn-add", { name: "Reviewer", role: "Code reviewer", avatar: "robot", color: "#38bdf8", search: "opus", model: "claude-opus-5-6-xhigh" });
  await idle("reviewer");
  await sleep(500);

  await caption("Chat, and watch it think and use tools");
  await click('.sprite[data-id="scout"]');
  await ask("Why do discount codes fail at checkout?");
  await idle("scout");
  await sleep(2400);

  await caption("Agents can message each other");
  await ask("Ask Reviewer to check that fix");
  await move("#mesh-count");
  await idle("scout");
  await sleep(2400);

  await caption("Questions wait for your answer");
  await ask("Fix both");
  await until(() => run(`!$("question").hidden`), "the question");
  await sleep(900);
  await click("#ext-controls button", "Edit and run the tests");
  await idle("scout");
  await sleep(1500);

  await caption("Type / for commands and skills");
  await click("#prompt-input");
  await type("/re", 160);
  await sleep(700);
  await press("ArrowDown", 40);
  await sleep(900);
  await press("Escape", 27);
  await run(`promptEl.value = "", promptEl.dispatchEvent(new Event("input", { bubbles: true })), null`);

  await caption("Keep track of ongoing work");
  await click("#btn-work");
  await sleep(2600);
  await click("#dlg-work [data-close]");

  await caption("Light and dark themes");
  await click("#btn-theme");
  await sleep(2400);
}

function encode(dir, frames) {
  // Chrome sends a frame only when something changes, so each one lasts until the next.
  const list = frames.map(({ file, at }, i) => `file '${file}'\nduration ${Math.max(0.001, (frames[i + 1]?.at ?? at + 0.5) - at).toFixed(4)}`);
  fs.writeFileSync(path.join(dir, "frames.txt"), `${list.join("\n")}\nfile '${frames.at(-1).file}'\n`);
  const filter = `fps=${FPS},split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle`;
  execFileSync("docker", ["run", "--rm", "--network", "none", "-v", `${dir}:/work`, "-w", "/work", FFMPEG_IMAGE,
    "-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-i", "frames.txt", "-filter_complex", filter, "demo.gif"], { stdio: "inherit" });
  fs.copyFileSync(path.join(dir, "demo.gif"), OUT);
}

async function record() {
  if (fs.existsSync(PROJECT)) throw new Error(`${PROJECT} already exists. Move it first, because the recording creates and then deletes it.`);
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-studio-demo-")));
  const home = path.join(tmp, "home"), framesDir = path.join(tmp, "frames"), piBin = path.join(tmp, "pi");
  for (const dir of [PROJECT, path.join(home, "notes"), framesDir]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(piBin, `#!/bin/sh\nexec "${process.execPath}" "${SELF}" --as-pi "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(home, "notes", "tracker.md"), TRACKER);
  fs.writeFileSync(path.join(tmp, "settings.json"), JSON.stringify({ trackerPath: "~/notes/tracker.md" }));
  fs.writeFileSync(path.join(tmp, "agents.json"), "[]");

  const port = await new Promise((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
  const url = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(ROOT, "server.mjs")], {
    env: { PATH: process.env.PATH, HOME: home, PORT: String(port), PI_BIN: piBin, PI_ROSTER_FILE: path.join(tmp, "agents.json"), PI_SETTINGS_FILE: path.join(tmp, "settings.json"), PI_SESSIONS_ROOT: path.join(tmp, "sessions"), PI_CODING_AGENT_DIR: tmp, PI_AUTH_FILE: path.join(tmp, "auth.json"), PI_DEFAULT_CWD: PROJECT },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${path.join(tmp, "chrome")}`, "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  let page;
  try {
    await until(async () => (await fetch(`${url}/api/agents`)).ok, "Studio");
    page = await openPage(chrome, framesDir);
    await page.send("Page.navigate", { url });
    await until(() => page.run("!!state.connected"), "the page");
    await page.move("#btn-add-first");
    await page.send("Page.startScreencast", { format: "png" });
    await perform(page);
    await page.send("Page.stopScreencast");
    encode(framesDir, page.frames);
    const seconds = page.frames.at(-1).at - page.frames[0].at;
    console.log(`${path.relative(process.cwd(), OUT)}: ${seconds.toFixed(0)}s, ${page.frames.length} frames, ${(fs.statSync(OUT).size / 1e6).toFixed(1)} MB`);
  } finally {
    page?.close();
    const gone = Promise.all([server, chrome].map((p) => p.exitCode ?? new Promise((r) => p.once("exit", r))));
    server.kill("SIGTERM");
    chrome.kill("SIGTERM");
    await gone;
    if (process.env.KEEP_FRAMES) console.log(`Frames kept in ${framesDir}`);
    else fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    fs.rmSync(PROJECT, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--as-pi") runAsPi();
else await record();
