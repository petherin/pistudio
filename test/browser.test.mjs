import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";

// Selections, clicks, and focus only behave properly in a real browser, so these checks drive headless Chrome.
const CHROME = [
  process.env.CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((p) => p && fs.existsSync(p));

const MOCK_PI = `#!/usr/bin/env node
const models = [
  { provider: "cursor", id: "claude-opus-5-5-xhigh", name: "Opus 5.5" },
  { provider: "cursor", id: "claude-opus-5-6-xhigh", name: "Opus 5.6" },
  { provider: "github-copilot", id: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
];
const data = { get_state: {}, get_available_models: { models }, get_commands: { commands: [] }, get_messages: { messages: [] } };
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, type } = JSON.parse(line);
  console.log(JSON.stringify({ id, type: "response", command: type, success: true, data: data[type] || {} }));
});
`;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer().on("error", reject);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function until(check, what) {
  for (let i = 0; i < 100; i++) {
    const value = await Promise.resolve().then(check).catch(() => null);
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

// Chrome's helper processes can outlive it briefly and keep writing. A leftover temp folder is not a failure.
const removeTmp = (dir) => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});

async function openPage(chrome, url) {
  let log = "";
  chrome.stderr.on("data", (d) => (log += d));
  const ws = new WebSocket(await until(() => log.match(/DevTools listening on (ws:\S+)/)?.[1], "Chrome"));
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const pending = new Map();
  let seq = 0, sessionId;
  ws.onmessage = (e) => {
    const { id, result, error } = JSON.parse(e.data);
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (error) p.reject(new Error(error.message)); else p.resolve(result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++seq, { resolve, reject });
    ws.send(JSON.stringify({ id: seq, method, params, sessionId }));
  });
  const { targetId } = await send("Target.createTarget", { url });
  ({ sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));

  const run = async (expression) => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  const mouse = async (type, selector) => {
    const { x, y } = await run(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  };
  return {
    run,
    mouse,
    click: async (selector) => { await mouse("mousePressed", selector); await mouse("mouseReleased", selector); },
    type: (text) => send("Input.insertText", { text }),
    enter: async () => { for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : undefined }); },
    // Delivers live events as the host would, then waits for the page to draw them.
    emit: (...events) => run(`(async () => {
      for (const [event, data] of ${JSON.stringify(events)}) es.dispatchEvent(new MessageEvent(event, { data: encodeURIComponent(JSON.stringify(data)) }));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    })()`),
    close: () => ws.close(),
  };
}

test("model picker and text selection work in a real browser", { skip: CHROME ? false : "Chrome is not installed" }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-studio-browser-"));
  const mockPi = path.join(tmp, "mock-pi");
  fs.writeFileSync(mockPi, MOCK_PI, { mode: 0o755 });
  fs.writeFileSync(path.join(tmp, "agents.json"), JSON.stringify([{ id: "scout", name: "Scout", x: 200, y: 200 }]));
  const port = await getFreePort(), url = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(import.meta.dirname, "..", "server.mjs")], {
    env: { ...process.env, PORT: String(port), PI_BIN: mockPi, PI_ROSTER_FILE: path.join(tmp, "agents.json"), PI_SESSIONS_ROOT: path.join(tmp, "sessions"), PI_CODING_AGENT_DIR: tmp, PI_AUTH_FILE: path.join(tmp, "auth.json"), PI_DEFAULT_CWD: tmp },
    stdio: "ignore",
  });
  const chrome = spawn(CHROME || "", ["--headless=new", "--window-size=1280,900", "--remote-debugging-port=0", `--user-data-dir=${path.join(tmp, "chrome")}`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  let page;
  try {
    await until(async () => (await (await fetch(`${url}/api/agents`)).json()).agents[0].status === "idle", "Studio");
    page = await openPage(chrome, url);
    const { run, click, mouse, type, enter, emit } = page;
    await until(() => run("!!state.connected"), "the page");

    await t.test("a model can be searched for and chosen before the agent exists", async () => {
      const chosen = () => run(`[$("new-provider").value, $("new-model").value, $("new-model-label").textContent]`);
      const options = () => run(`[...document.querySelectorAll("#new-model-list .pop-item")].map((b) => b.textContent)`);
      await run("openAdd()");
      await click("#btn-new-model");
      await until(async () => (await options()).length === 4, "the model list");
      assert.equal((await options())[0], "Pi default");
      await type("opus 5.6");
      assert.deepEqual(await options(), ["claude-opus-5-6-xhigh"]);
      await enter();
      assert.deepEqual(await chosen(), ["cursor", "claude-opus-5-6-xhigh", "cursor/claude-opus-5-6-xhigh"]);
      assert.equal(await run(`$("dlg-add").open && !$("pop-new-model").matches(":popover-open")`), true, "Enter picks a model without submitting the form");

      // A model Pi has not listed can still be typed in full
      await click("#btn-new-model");
      await type("acme/custom-1");
      assert.deepEqual(await options(), ["Use acme/custom-1"]);
      await click("#new-model-list .pop-item");
      await run(`$("new-name").value = "Custom"; $("form-add").requestSubmit()`);
      const added = await until(async () => (await (await fetch(`${url}/api/agents`)).json()).agents.find((a) => a.id === "custom"), "the new agent");
      assert.deepEqual([added.provider, added.modelId], ["acme", "custom-1"]);

      await until(() => run(`!$("dlg-add").open`), "the dialog to close");
      await run("openAdd()");
      assert.deepEqual(await chosen(), ["", "", "Pi default"], "the last choice does not carry over");
      await run(`$("dlg-add").close()`);
    });

    await t.test("selected text and clicks survive a streaming reply", async () => {
      await run(`selectAgent("scout")`);
      const agent = await run(`state.agents.get("scout")`);
      const delta = (part, kind, text) => ["chat_delta", { agentId: "scout", messageId: "m1", part, type: kind, delta: text }];
      const selection = () => run("getSelection().toString()");
      await emit(
        ["agent_update", { ...agent, status: "thinking" }],
        ["chat_message", { agentId: "scout", message: { id: "m1", role: "assistant", streaming: true, ts: 1, parts: [] } }],
        delta(0, "thinking", "Where is the config?"),
        delta(1, "text", "Reading the **config** file"),
      );
      await run(`getSelection().selectAllChildren(document.querySelector(".msg-text strong"))`);
      assert.equal(await selection(), "config");
      await emit(delta(1, "text", " now, then the tests."));
      await emit(delta(1, "text", "\n\nA second paragraph."));
      assert.equal(await selection(), "config", "more of the same text arrives");

      await emit(delta(2, "thinking", "It is missing"));
      assert.equal(await run(`!!document.querySelector(".steps .update strong") && !document.querySelector(".msg-text")`), true);
      assert.equal(await selection(), "config", "the text moves into the log");

      // The press and the release land on either side of a redraw
      const step = '.call[data-key="m1:0"]';
      assert.equal(await run(`document.querySelector('${step}').getAttribute("aria-expanded")`), "false");
      await mouse("mousePressed", step);
      await emit(delta(2, "thinking", ", so check the docs"));
      await mouse("mouseReleased", step);
      assert.equal(await run(`document.querySelector('${step}').getAttribute("aria-expanded")`), "true");

      await run(`getSelection().selectAllChildren(document.querySelector(".steps .update strong"))`);
      await emit(delta(3, "text", "All done."), ["agent_update", { ...agent, status: "idle" }]);
      assert.equal(await selection(), "config", "the turn ends");
      assert.equal(await run(`document.querySelector(".msg-text").textContent`), "All done.");

      // What is on screen after all those updates must match a fresh drawing of the same messages
      const drawn = await run("messagesEl.innerHTML");
      assert.equal(await run("renderMessages(), messagesEl.innerHTML"), drawn);
    });
  } finally {
    page?.close();
    server.kill("SIGTERM");
    const gone = new Promise((r) => chrome.once("exit", r));
    chrome.kill("SIGTERM");
    await gone;
    await removeTmp(tmp);
  }
});

test("the cloud setup checklist follows the chosen provider", { skip: CHROME ? false : "Chrome is not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-studio-setup-ui-"));
  const mockPi = path.join(tmp, "mock-pi");
  const mockGh = path.join(tmp, "mock-gh");
  fs.writeFileSync(mockPi, MOCK_PI, { mode: 0o755 });
  // Signed in with a token, with a repository that does not have Claude yet.
  fs.writeFileSync(mockGh, `#!/bin/sh
case "$*" in
  "api user"*) echo me;;
  "--version") echo "gh version 2.97.0";;
  "auth token") echo github_pat_dummy;;
  "api repos/acme-org/demo --jq"*) echo acme-org/demo;;
  "api repos/acme-org/demo/contents/"*) echo "gh: Not Found (HTTP 404)" >&2; exit 1;;
  *) echo "[]";;
esac
`, { mode: 0o755 });
  const port = await getFreePort(), url = `http://127.0.0.1:${port}`;
  const env = { ...process.env };
  delete env.CURSOR_API_KEY;
  const server = spawn(process.execPath, [path.join(import.meta.dirname, "..", "server.mjs")], {
    env: { ...env, PORT: String(port), PI_BIN: mockPi, PI_GH_BIN: mockGh, PI_ROSTER_FILE: path.join(tmp, "agents.json"), PI_SETTINGS_FILE: path.join(tmp, "settings.local.json"), PI_SESSIONS_ROOT: path.join(tmp, "sessions"), PI_CODING_AGENT_DIR: tmp, PI_AUTH_FILE: path.join(tmp, "auth.json"), PI_DEFAULT_CWD: tmp },
    stdio: "ignore",
  });
  const chrome = spawn(CHROME || "", ["--headless=new", "--window-size=1280,900", "--remote-debugging-port=0", `--user-data-dir=${path.join(tmp, "chrome")}`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  let page;
  try {
    await until(async () => (await fetch(`${url}/api/agents`)).ok, "Studio");
    page = await openPage(chrome, url);
    const { run } = page;
    await until(() => run("!!state.connected"), "the page");
    const choose = (source) => run(`$("new-cloud-source").value = "${source}"; $("new-cloud-source").dispatchEvent(new Event("change"))`);
    const shows = (title, text) => until(() => run(`$("cloud-setup-summary").textContent === ${JSON.stringify(title)} && $("cloud-setup-steps").textContent.includes(${JSON.stringify(text)})`), `${title}: ${text}`);

    await run(`openAdd(); setAddMode("cloud"); $("new-cloud-repo").value = "acme-org/demo"`);
    await choose("claude");
    await shows("Setup: 1 step to do", "/install-github-app");
    await choose("copilot");
    await shows("Setup: 1 step to do", "gh auth login --web");
    await choose("cursor");
    await shows("Setup: 1 step to do", "Add your API key");
    await run(`document.querySelector("[data-cloud-settings]").click()`);
    assert.equal(await run(`$("dlg-cloud").open && !$("dlg-add").open`), true, "the button leads to where the key goes");
  } finally {
    page?.close();
    server.kill("SIGTERM");
    const gone = new Promise((r) => chrome.once("exit", r));
    chrome.kill("SIGTERM");
    await gone;
    await removeTmp(tmp);
  }
});
