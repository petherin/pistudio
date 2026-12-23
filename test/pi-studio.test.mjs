import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { appendDelta, consumeJsonlChunk, finishToolCall, normalizeHistoryMessages, replyText, syncParts } from "../lib/rpc-parser.mjs";
import {
  DEFAULT_ROSTER,
  normalizeAgentId,
  saveRosterFile,
  loadRosterFile,
  computeAgentPatch,
} from "../lib/roster.mjs";
import { readAuthFile, writeAuthFile, resolveExtensionAuthStatus } from "../lib/auth.mjs";
import { parseTrackerMarkdown, loadTrackerSettings, saveTrackerSettings, readTrackerFile } from "../lib/tracker.mjs";
import { setupTicketTracker } from "../lib/tracker-setup.mjs";

test("consumeJsonlChunk handles split chunks, CRLF, and preserves U+2028/U+2029 inside JSON", () => {
  const part1 = '{"type":"a","text":"line\u2028sep"}\r\n{"type":';
  const r1 = consumeJsonlChunk("", part1);
  assert.equal(r1.errors.length, 0);
  assert.equal(r1.records.length, 1);
  assert.equal(r1.records[0].text, "line\u2028sep");
  assert.equal(r1.remainder, '{"type":');

  const r2 = consumeJsonlChunk(r1.remainder, '"b","val":2}\n');
  assert.equal(r2.errors.length, 0);
  assert.deepEqual(r2.records, [{ type: "b", val: 2 }]);
  assert.equal(r2.remainder, "");
});

test("consumeJsonlChunk collects malformed JSON errors without throwing", () => {
  const res = consumeJsonlChunk("", "not-json\n{\"ok\":true}\n");
  assert.equal(res.errors.length, 1);
  assert.deepEqual(res.records, [{ ok: true }]);
});

test("normalizeHistoryMessages extracts text from string and block arrays and filters roles", () => {
  const msgs = normalizeHistoryMessages([
    { role: "system", content: "ignored" },
    { role: "user", content: "hi", timestamp: 100 },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hmm" },
        { type: "text", text: "hello " },
        { type: "text", text: "world" },
      ],
      timestamp: 200,
    },
  ]);
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].role, "user");
  assert.equal(msgs[0].text, "hi");
  assert.equal(msgs[1].role, "assistant");
  assert.deepEqual(msgs[1].parts.map((p) => [p.type, p.text]), [["thinking", "hmm"], ["text", "hello "], ["text", "world"]]);
  assert.equal(msgs[0].ts, 100);
  assert.equal(msgs[1].ts, 200);
});

test("history timestamps preserve zero and ISO dates without inventing missing times", () => {
  const timestamps = [0, "2026-03-01T10:20:30Z", undefined, null];
  const msgs = normalizeHistoryMessages(timestamps.map((timestamp) => ({ role: "user", content: "hi", timestamp })));
  assert.deepEqual(msgs.map((m) => m.ts), [0, "2026-03-01T10:20:30Z", null, null]);
});

test("history keeps tool calls and matches each result to its own call", () => {
  const msgs = normalizeHistoryMessages([
    { role: "user", content: "go" },
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.md" } },
        { type: "toolCall", id: "c2", name: "read", arguments: { path: "missing.md" } },
        { type: "toolCall", id: "c3", name: "bash", arguments: { command: "sleep 9" } },
      ],
    },
    { role: "toolResult", toolCallId: "c2", isError: true, content: [{ type: "text", text: "ENOENT" }] },
    { role: "toolResult", toolCallId: "c1", isError: false, content: [{ type: "text", text: "contents" }] },
    { role: "toolResult", toolCallId: "unknown", content: [] },
  ]);
  assert.equal(msgs.length, 2);
  assert.deepEqual(
    msgs[1].parts.filter((p) => p.type === "tool").map(({ id, done, isError, output }) => [id, done, isError, output]),
    [["c1", true, false, "contents"], ["c2", true, true, "ENOENT"], ["c3", false, undefined, undefined]]
  );
});

test("long tool output keeps its start and end", () => {
  const call = {};
  finishToolCall(call, { content: [{ type: "text", text: `START${"x".repeat(50_000)}END` }] });
  assert.ok(call.output.startsWith("START") && call.output.endsWith("END"));
  assert.ok(call.output.length < 20_100);
  assert.match(call.output, /30008 characters hidden/);
});

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function loadChatRenderer(state, { busy = true } = {}) {
  const html = fs.readFileSync(path.join(import.meta.dirname, "..", "public", "index.html"), "utf8");
  const start = html.indexOf("    function toolArg(");
  const end = html.indexOf("    const nearBottom =", start);
  assert.ok(start >= 0 && end > start);
  return new Function(
    "document", "state", "escapeHtml", "isBusy", "selected", "renderMarkdown", "stickerArt", "icon",
    `${html.slice(start, end)}; return { messageTimestamp, messageNode, turnAt };`
  )(
    { createElement: () => ({ dataset: {} }) },
    state, escapeHtml, () => busy, () => ({}), escapeHtml, () => "", (name) => `[${name}]`
  );
}

const chatState = (messages, expanded = []) => ({
  agents: new Map(), selectedId: "a", messagesByAgent: new Map([["a", messages]]), expanded: new Map(expanded.map((key) => [key, true])),
});

test("tool calls show failures, output, and whether they are still running", () => {
  const message = {
    id: "m1", role: "assistant", streaming: false,
    parts: [
      { type: "tool", name: "read", args: { path: "a.md" }, done: true, isError: false, output: "file <contents>" },
      { type: "tool", name: "bash", args: { command: "false" }, done: true, isError: true, output: "exit code 1" },
      { type: "tool", name: "grep", args: {}, done: false },
    ],
  };
  const state = chatState([message], ["m1:0", "m1:1", "m1:2"]);
  const running = loadChatRenderer(state).messageNode([message]).innerHTML;
  assert.match(running, /class="call done"[^>]*>\[check\]<b>read/);
  assert.match(running, /file &lt;contents&gt;/);
  assert.match(running, /class="call failed"[^>]*>\[close\]<b>bash<\/b><span class="fail">Failed/);
  assert.match(running, /Error<\/div><pre>exit code 1/);
  assert.match(running, /class="call busy"[^>]*>\[tool\]<b>grep/);
  assert.match(running, /Still running/);
  assert.ok(!running.includes("Stopped before replying"));

  const stopped = loadChatRenderer(state, { busy: false }).messageNode([message]).innerHTML;
  assert.ok(!stopped.includes("call busy"));
  assert.match(stopped, /Stopped before finishing/);
  assert.match(stopped, /Stopped before replying/);
});

test("a finished turn folds its thinking and updates away from the reply", () => {
  const turn = [
    { id: "m1", role: "assistant", parts: [
      { type: "thinking", text: "Where is the config?\n\n" },
      { type: "text", text: "Checking the config." },
      { type: "tool", name: "read", args: {}, done: true, isError: true, output: "ENOENT" },
    ] },
    { id: "m2", role: "assistant", parts: [{ type: "text", text: "The config is missing." }] },
  ];
  const messages = [{ id: "u1", role: "user", from: "You", text: "hi" }, ...turn];
  const closed = loadChatRenderer(chatState(messages), { busy: false });
  assert.deepEqual(closed.turnAt(messages, 2).map((m) => m.id), ["m1", "m2"]);
  const html = closed.messageNode(turn).innerHTML;
  assert.match(html, /aria-expanded="false">\[down\]Worked through 3 steps<span class="fail">· 1 failed/);
  assert.match(html, /<div class="msg-text md" data-part="m2:0">The config is missing\.<\/div>/);
  assert.ok(!html.includes("Checking the config."));

  const open = loadChatRenderer(chatState(messages, ["m1"]), { busy: false }).messageNode(turn).innerHTML;
  assert.match(open, /<b>Thought<\/b><span class="arg said">Where is the config\?/);
  assert.match(open, /<div class="update md" data-part="m1:1">Checking the config\.<\/div>/);
});

test("a running turn shows the current thought, and text joins the log only once more work follows", () => {
  const message = { id: "m1", role: "assistant", streaming: true, parts: [{ type: "text", text: "Looking now." }] };
  const user = { id: "u1", role: "user", from: "You", text: "hi" };
  const render = (...later) => loadChatRenderer(chatState([user, message, ...later])).messageNode([message]);
  assert.equal(render().innerHTML, '<div class="msg-text md" data-part="m1:0">Looking now.</div>');

  message.parts.push({ type: "thinking", text: "Two files match" });
  const live = render();
  assert.match(live.className, /\blive\b/);
  assert.match(live.innerHTML, /Working · 2 steps/);
  assert.match(live.innerHTML, /<div class="update md" data-part="m1:0">Looking now\.<\/div>/);
  assert.match(live.innerHTML, /<b>Thinking<\/b><\/button><div class="thought-text now" data-part="m1:1">Two files match/);
  assert.ok(!live.innerHTML.includes("msg-text"));

  assert.match(render({ id: "u2", role: "user", from: "You (steer)", text: "also" }).className, /\blive\b/);
  assert.doesNotMatch(render({ id: "u2", role: "user", from: "You", text: "next" }).className, /\blive\b/);
});

test("streamed blocks stay separate and the final content wins", () => {
  const parts = [];
  appendDelta(parts, "thinking", 0, "Hm");
  appendDelta(parts, "text", 1, "Checking ");
  assert.equal(appendDelta(parts, "text", 1, "tests."), 1);
  parts.push({ type: "tool", id: "t1", done: true });
  assert.equal(appendDelta(parts, "text", 2, "All pas"), 3);
  syncParts(parts, [{ type: "thinking", thinking: "Hmm" }, { type: "text", text: "Checking tests." }, { type: "text", text: "All pass." }]);
  assert.deepEqual(parts.map((p) => p.text ?? p.id), ["Hmm", "Checking tests.", "t1", "All pass."]);
  assert.equal(replyText({ parts }), "All pass.");
  assert.equal(replyText(null), "");
});

test("chat renders local timestamps for user, peer, assistant, and streaming messages", () => {
  const { messageTimestamp, messageNode } = loadChatRenderer({ ...chatState([]), agents: new Map([["peer", { name: "Scout" }]]) });
  const now = new Date();
  const stamp = messageTimestamp(now.getTime());
  assert.ok(stamp.includes(`datetime="${now.toISOString()}"`));
  assert.ok(stamp.includes(escapeHtml(now.toLocaleString(undefined, { hour: "2-digit", minute: "2-digit" }))));
  assert.ok(stamp.includes('title="'));
  assert.ok(stamp.includes('aria-label="'));
  assert.match(messageTimestamp("2020-01-02T03:04:05Z"), />[^<]*2020[^<]*<\/time>/);
  for (const invalid of [undefined, null, "", "bad date", NaN]) assert.equal(messageTimestamp(invalid), "");
  for (const msg of [
    { role: "user" }, { role: "user", from: "Scout" }, { role: "user", from: "You (steer)" },
    { role: "assistant" }, { role: "assistant", streaming: true },
  ]) {
    const content = msg.role === "user" ? { text: "hello" } : { parts: [{ type: "text", text: "hello" }] };
    const node = messageNode([{ id: "test", ts: now.getTime(), ...content, ...msg }]);
    assert.equal((node.innerHTML.match(/<time /g) || []).length, 1);
    assert.ok(node.innerHTML.endsWith(stamp));
  }
  assert.ok(!messageNode([{ id: "old", role: "user", text: "old message" }]).innerHTML.includes("<time"));
});

test("messages from other agents show the sender, not the raw prefix, after a restart", () => {
  const { messageNode } = loadChatRenderer({ ...chatState([]), agents: new Map([["scout", { name: "Scout" }]]) });
  const render = (content, from) => {
    const [saved] = normalizeHistoryMessages([{ role: "user", content }]);
    return messageNode([{ ...saved, from }]);
  };
  const prompt = '[Message from agent "Scout" (scout)]:\nHi <Steve>\n[note]:\nbye';
  const reloaded = render(prompt);
  assert.equal(reloaded.className, "msg user peer");
  assert.equal(reloaded.innerHTML, '<div class="msg-from"><span class="sticker xs"></span>Scout</div>Hi &lt;Steve&gt;\n[note]:\nbye');
  assert.equal(render(prompt, "Scout").innerHTML, reloaded.innerHTML);

  // An agent that has since been removed keeps its name but has no icon.
  const removed = render('[Message from agent "Mal "the wiz" (v2)" (malcolm)]:\nHello');
  assert.equal(removed.className, "msg user peer");
  assert.equal(removed.innerHTML, '<div class="msg-from">Mal &quot;the wiz&quot; (v2)</div>Hello');

  const quoted = render('Why does it say [Message from agent "Scout" (scout)]:\nhere?');
  assert.equal(quoted.className, "msg user");
  assert.match(quoted.innerHTML, /You: <\/span>Why does it say \[Message from agent/);
});

test("normalizeAgentId sanitizes arbitrary names safely", () => {
  assert.equal(normalizeAgentId("  My SRE Bot! "), "my-sre-bot");
  assert.equal(normalizeAgentId("coder_1"), "coder_1");
  assert.match(normalizeAgentId("!!!"), /^agent-/);
});

test("roster persistence saves atomically and respects an intentionally empty roster", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-studio-roster-"));
  const file = path.join(dir, "agents.json");

  // Missing file returns default General Purpose roster
  const initial = loadRosterFile(file);
  assert.equal(initial.existed, false);
  assert.equal(initial.entries.length, DEFAULT_ROSTER.length);
  assert.ok(initial.entries.every((a) => a.role === "General Purpose"));

  // Saving empty roster preserves [] instead of reseeding defaults
  saveRosterFile(file, []);
  const empty = loadRosterFile(file);
  assert.equal(empty.existed, true);
  assert.deepEqual(empty.entries, []);

  // Saving a custom agent round-trips cleanly
  saveRosterFile(file, [
    {
      id: "scout",
      name: "Scout",
      role: "Reviewer",
      avatar: "fox",
      color: "#fb923c",
      x: 123.7,
      y: 456.2,
      cwd: "/tmp",
      tools: "read,grep",
      noSkills: false,
      noMcp: true,
      systemPrompt: "Be thorough",
      provider: "cursor",
      modelId: "composer-2.5",
      thinkingLevel: "high",
    },
  ]);
  const loaded = loadRosterFile(file);
  assert.equal(loaded.entries.length, 1);
  assert.equal(loaded.entries[0].x, 124);
  assert.equal(loaded.entries[0].systemPrompt, "Be thorough");

  fs.rmSync(dir, { recursive: true, force: true });
});

test("computeAgentPatch restarts only when runtime config changes, not for avatar/color", () => {
  const base = {
    name: "Nova",
    role: "General Purpose",
    cwd: "/repo",
    tools: "",
    noSkills: false,
    noMcp: false,
    systemPrompt: "",
    avatar: "wizard",
    color: "#818cf8",
  };

  const visualOnly = computeAgentPatch(base, { avatar: "dragon", color: "#10b981" }, "/repo");
  assert.equal(visualOnly.needsRestart, false);
  assert.equal(visualOnly.next.avatar, "dragon");

  const promptChange = computeAgentPatch(base, { systemPrompt: "Use sre skill" }, "/repo");
  assert.equal(promptChange.needsRestart, true);
  assert.equal(promptChange.next.systemPrompt, "Use sre skill");
});

test("auth file writes with 0600 permissions and resolves extension provider readiness", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-studio-auth-"));
  const authPath = path.join(dir, "auth.json");

  assert.deepEqual(readAuthFile(authPath), {});
  writeAuthFile(authPath, { cursor: { type: "oauth", access: "tok", refresh: "ref" } });

  const mode = fs.statSync(authPath).mode & 0o777;
  assert.equal(mode, 0o600);

  const auth = readAuthFile(authPath);
  assert.equal(resolveExtensionAuthStatus("cursor", auth).status, "ready");
  assert.equal(resolveExtensionAuthStatus("other", auth).status, "not_ready");

  fs.rmSync(dir, { recursive: true, force: true });
});

test("index.html script parses cleanly and every element it looks up exists in DOM", () => {
  const html = fs.readFileSync(path.join(import.meta.dirname, "..", "public", "index.html"), "utf8");
  const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(scriptMatch, "index.html should contain a <script> block");
  assert.doesNotThrow(() => new Function(scriptMatch[1]));

  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const refs = [...scriptMatch[1].matchAll(/(?:getElementById|\$)\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.ok(refs.length > 50, "expected to find the script's DOM lookups");
  for (const ref of refs) {
    assert.ok(ids.has(ref), `Missing DOM id="${ref}" referenced in index.html script`);
  }
  for (const prefix of ["new", "edit"]) {
    for (const id of [
      `${prefix}-avatar-file`,
      `${prefix}-custom-avatar`,
      `${prefix}-custom-preview`,
      `btn-${prefix}-upload`,
      `btn-${prefix}-clear-img`,
    ]) {
      assert.ok(ids.has(id), `Missing custom avatar DOM id="${id}"`);
    }
  }
});

test("tracker parser extracts Resume Here, Summary Board, callout, and last updated", () => {
  const md = [
    "# Active Ticket Tracker",
    "",
    "**Last updated:** 2026-12-22 14:00 UTC",
    "",
    "> **CHANGE FREEZE:** No prod deploys.",
    "",
    "---",
    "",
    "## Resume Here (Tue 22 Dec)",
    "",
    "1. **PROJ-1:** Ship feature.",
    "",
    "---",
    "",
    "## Summary Board",
    "",
    "| Ticket | Status |",
    "| --- | --- |",
    "| PROJ-1 | In Progress |",
    "",
  ].join("\n");

  const parsed = parseTrackerMarkdown(md);
  assert.equal(parsed.title, "Active Ticket Tracker");
  assert.equal(parsed.lastUpdated, "2026-12-22 14:00 UTC");
  assert.match(parsed.callout, /CHANGE FREEZE/);
  assert.equal(parsed.resumeHere?.heading, "Resume Here (Tue 22 Dec)");
  assert.match(parsed.resumeHere?.body || "", /PROJ-1/);
  assert.equal(parsed.summaryBoard?.heading, "Summary Board");
  assert.match(parsed.summaryBoard?.body || "", /\| PROJ-1 \| In Progress \|/);
});

test("tracker settings persist atomically and readTrackerFile handles missing or valid files", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-studio-tracker-"));
  try {
    const settingsFile = path.join(tmp, "settings.local.json");
    assert.deepEqual(loadTrackerSettings(settingsFile), { trackerPath: "" });
    assert.equal(readTrackerFile("").configured, false);

    const missing = readTrackerFile(path.join(tmp, "nope.md"));
    assert.equal(missing.configured, true);
    assert.equal(missing.exists, false);
    assert.match(missing.error, /not found/i);

    const outside = readTrackerFile("/etc/passwd");
    assert.equal(outside.exists, false);
    assert.match(outside.error, /\.md|home directory/i);

    const nonMd = readTrackerFile(path.join(tmp, "secret.txt"));
    assert.equal(nonMd.exists, false);
    assert.match(nonMd.error, /\.md/i);

    const trackerFile = path.join(tmp, "tracker.md");
    fs.writeFileSync(trackerFile, "# Work\n\n## Resume Here\n- Next step\n");
    saveTrackerSettings(settingsFile, { trackerPath: trackerFile });
    assert.deepEqual(loadTrackerSettings(settingsFile), { trackerPath: trackerFile });

    const loaded = readTrackerFile(trackerFile);
    assert.equal(loaded.exists, true);
    assert.equal(loaded.parsed.title, "Work");
    assert.match(loaded.parsed.resumeHere.body, /Next step/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("setupTicketTracker creates starter files, preserves existing tracker, and installs working tracker-edit.py", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-studio-tracker-setup-"));
  try {
    const trackerDir = path.join(tmp, "agent-shared");
    const settingsFile = path.join(tmp, "settings.local.json");
    const piAgentsMd = path.join(tmp, "pi-agent", "AGENTS.md");

    const first = setupTicketTracker({ trackerDir, settingsFile, piAgentsMd, configurePiAgentsMd: true });
    assert.equal(first.createdTracker, true);
    assert.equal(first.updatedPiAgentsMd, true);
    assert.equal(loadTrackerSettings(settingsFile).trackerPath, first.trackerFile);
    assert.match(fs.readFileSync(piAgentsMd, "utf8"), /tracker-edit\.py/);

    // Generated tracker-edit.py works out of the box without any hardcoded paths
    const readOut = execFileSync("python3", [first.editScript, "read"], { encoding: "utf8" });
    const shaMatch = readOut.match(/^SHA256: ([0-9a-f]{64})\n---\n/);
    assert.ok(shaMatch, "expected SHA256 header from tracker-edit.py read");
    execFileSync(
      "python3",
      [first.editScript, "replace", "--sha", shaMatch[1], "--old", "Add your current priority or next action here.", "--new", "Ship opt-in tracker setup.", "--bump-updated"],
      { encoding: "utf8" }
    );
    assert.match(fs.readFileSync(first.trackerFile, "utf8"), /Ship opt-in tracker setup\./);

    // Re-running preserves existing tracker content and does not duplicate AGENTS.md snippet
    const second = setupTicketTracker({ trackerDir, settingsFile, piAgentsMd, configurePiAgentsMd: true });
    assert.equal(second.createdTracker, false);
    assert.equal(second.updatedPiAgentsMd, false);
    assert.match(fs.readFileSync(first.trackerFile, "utf8"), /Ship opt-in tracker setup\./);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
