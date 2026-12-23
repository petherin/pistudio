import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fromBinary } from "@bufbuild/protobuf";
import {
  BUNDLED_CURSOR_ENTRY,
  BUNDLED_CURSOR_PACKAGE,
  bundledCursorExtension,
  cursorSetupNotice,
  findInstalledCursorExtension,
} from "../lib/cursor-extension.mjs";

let tmp;
let ext;

// Run the real bundled code with real protobufs. Only Pi's own modules, which Pi supplies at runtime, are stubbed.
before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cursor-ext-"));
  fs.symlinkSync(path.join(import.meta.dirname, "..", "node_modules"), path.join(tmp, "node_modules"), "dir");
  fs.writeFileSync(path.join(tmp, "pi.mjs"), `
    export const getCurrentSystemPrompt = (messages) => messages.find((m) => m.role === "system")?.content;
    export const calculateCost = () => {}, createAssistantMessageEventStream = () => {};
    export const createBashTool = () => {}, createGrepTool = () => {}, createLsTool = () => {};
    const tool = (run) => () => ({ execute: async (_id, args) => ({ content: [{ type: "text", text: run(args) }] }) });
    export const createWriteTool = tool(({ path }) => "Wrote " + path);
    export const createReadTool = tool(({ path }) => {
      if (path === "missing.txt") throw new Error("ENOENT: no such file");
      return path === "big.txt" ? "x".repeat(50000) : "Contents of " + path;
    });
  `);
  const source = fs.readFileSync(BUNDLED_CURSOR_ENTRY, "utf8").replace(/from ["']@mariozechner\/pi-(ai|coding-agent)["']/g, 'from "./pi.mjs"');
  fs.writeFileSync(path.join(tmp, "index.mjs"), `${source}
    export { buildGrpcRequest, handleServerMessage, processInteractionUpdate, studioAttachTools, ConversationTurnStructureSchema, UserMessageSchema, ConversationStepSchema };`);
  ext = await import(pathToFileURL(path.join(tmp, "index.mjs")));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function request(messages) {
  const { conversationState, blobStore } = ext.buildGrpcRequest({ id: "m", name: "M" }, { messages }, { blobStore: new Map(), conversationId: "c" });
  const blob = (id) => {
    const bytes = blobStore.get(Buffer.from(id).toString("hex"));
    assert.ok(bytes, "every history reference must resolve to a stored blob");
    return bytes;
  };
  return {
    transcript: conversationState.rootPromptMessagesJson.map((id) => JSON.parse(Buffer.from(blob(id)).toString())),
    turns: conversationState.turns.map((id) => {
      const turn = fromBinary(ext.ConversationTurnStructureSchema, blob(id)).turn.value;
      return {
        user: fromBinary(ext.UserMessageSchema, blob(turn.userMessage)).text,
        steps: turn.steps.map((step) => fromBinary(ext.ConversationStepSchema, blob(step)).message.value.text),
      };
    }),
  };
}

test("bundled Cursor extension sends earlier messages as resolvable history and model context", () => {
  const messages = [
    { role: "system", content: "Actual Pi instructions" },
    { role: "user", content: "Give me a list" },
    { role: "assistant", content: [{ type: "thinking", thinking: "Private reasoning" }, { type: "text", text: "1. First" }] },
    { role: "toolResult", content: [{ type: "text", text: "Read succeeded" }] },
    { role: "user", content: "Do 1" },
  ];
  const original = JSON.stringify(messages);
  const { transcript, turns } = request(messages);
  assert.deepEqual(turns, [{ user: "Give me a list", steps: ["1. First", "[Tool Result]\nRead succeeded"] }]);
  assert.deepEqual(transcript, [
    { role: "system", content: "Actual Pi instructions" },
    { role: "user", content: [{ type: "text", text: "Give me a list" }] },
    { role: "assistant", content: [{ type: "text", text: "1. First" }] },
    { role: "user", content: [{ type: "text", text: "[Tool Result]\nRead succeeded" }] },
  ]);
  assert.equal(JSON.stringify(messages), original);
});

test("bundled Cursor extension starts a fresh session with no history", () => {
  const { transcript, turns } = request([{ role: "user", content: "Hello" }]);
  assert.deepEqual(turns, []);
  assert.deepEqual(transcript, [{ role: "system", content: "You are a helpful assistant." }]);
});

const streamState = () => ({
  currentTextBlock: null, currentThinkingBlock: null, setFirstTokenTime() {},
  setTextBlock(block) { this.currentTextBlock = block; }, setThinkingBlock(block) { this.currentThinkingBlock = block; },
});

/** Feeds Cursor server messages through the real handler and returns the reply as Pi would save it. */
async function savedReply(steps) {
  const output = { role: "assistant", content: [] }, state = streamState();
  for (const [kind, name, value] of steps) {
    const message = { case: kind, value: { id: 1, execId: "", message: { case: name, value } } };
    await ext.handleServerMessage({ message }, output, { push() {} }, state, new Map(), { write() {} }, {});
  }
  assert.equal(output.cursorTools, undefined, "tools are attached only once the reply ends");
  ext.studioAttachTools(output);
  return JSON.parse(JSON.stringify(output));
}
const update = (name, value) => ["interactionUpdate", name, value];
const exec = (name, value) => ["execServerMessage", name, value];

test("tool activity is saved with the reply and replayed to the model in order", async () => {
  const reply = await savedReply([
    update("textDelta", { text: "Checking." }),
    update("toolCallStarted"),
    exec("readArgs", { toolCallId: "toolu_1", path: "a.txt" }),
    exec("writeArgs", { toolCallId: "toolu_1", path: "a.txt", fileText: "new", fileBytes: new Uint8Array() }),
    update("textDelta", { text: "Now the other." }),
    update("toolCallStarted"),
    exec("readArgs", { toolCallId: "toolu_2", path: "missing.txt" }),
    update("textDelta", { text: "Done." }),
  ]);
  assert.deepEqual(reply.content.map((b) => b.type), ["text", "text", "text"], "Pi would run a toolCall block again");
  const { transcript } = request([{ role: "user", content: "Edit it" }, reply, { role: "user", content: "What did you do?" }]);
  const entries = transcript.slice(2);
  const simplify = (p) => (p.type === "text" ? p.text : p.type === "tool-call" ? [p.toolName, p.args] : p.result);
  assert.deepEqual(entries.map((e) => [e.role, ...e.content.map(simplify)]), [
    ["assistant", "Checking.", ["Read", { path: "a.txt" }], ["Write", { path: "a.txt", content: "new" }]],
    ["tool", "Contents of a.txt"],
    ["tool", "Wrote a.txt"],
    ["assistant", "Now the other.", ["Read", { path: "missing.txt" }]],
    ["tool", "[Failed]\nENOENT: no such file"],
    ["assistant", "Done."],
  ]);
  const ids = (type) => entries.flatMap((e) => e.content).filter((p) => p.type === type).map((p) => p.toolCallId);
  assert.deepEqual(ids("tool-result"), ids("tool-call"));
  assert.equal(new Set(ids("tool-call")).size, 3, "a repeated Cursor ID must not be repeated to the model");
  for (const id of ids("tool-call")) assert.match(id, /^[\w-]{1,64}$/);
});

test("replayed tools cover exit codes, interrupted calls, and long output", async () => {
  const replay = (reply) => request([{ role: "user", content: "Go" }, reply, { role: "user", content: "Next" }]).transcript.slice(2);
  const [, shell] = replay(await savedReply([
    exec("shellStreamArgs", { toolCallId: "t", command: "echo hi; exit 3", workingDirectory: "", timeout: 0, fileOutputThresholdBytes: 40000n }),
  ]));
  assert.match(shell.content[0].result, /^Exit code: 3\n\nhi/);
  const interrupted = replay({ role: "assistant", content: [], stopReason: "aborted", cursorTools: [{ id: "t", name: "Shell", args: { command: "sleep 99" }, at: 0 }] });
  assert.deepEqual(interrupted.map((e) => e.role), ["assistant", "tool"]);
  assert.match(interrupted[1].content[0].result, /^\[No result/);
  const [, long] = replay(await savedReply([exec("readArgs", { toolCallId: "t", path: "big.txt" })]));
  assert.match(long.content[0].result, /^x{5000}\n\n\[40000 characters omitted\]\n\nx{5000}$/);
});

test("bundled Cursor extension separates the updates on either side of a tool call", () => {
  const output = { content: [] }, events = [], state = streamState();
  const send = (name, value) => ext.processInteractionUpdate({ message: { case: name, value } }, output, { push: (e) => events.push(e) }, state, {});
  send("toolCallStarted");
  send("textDelta", { text: "Reading " });
  send("textDelta", { text: "the code." });
  send("toolCallStarted");
  send("toolCallCompleted");
  send("textDelta", { text: "Now editing." });
  assert.deepEqual(output.content.map((b) => b.text), ["Reading the code.", "Now editing."]);
  assert.deepEqual(events.filter((e) => e.type === "text_end").map((e) => [e.contentIndex, e.content]), [[0, "Reading the code."]]);
});

test("Studio's copy is loaded only when Pi would not already load one", () => {
  const agentDir = fs.mkdtempSync(path.join(tmp, "agent-"));
  const cwd = fs.mkdtempSync(path.join(tmp, "cwd-"));
  const configure = (dir, settings) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings));
    return bundledCursorExtension(agentDir, cwd);
  };
  assert.equal(bundledCursorExtension(agentDir, cwd), BUNDLED_CURSOR_ENTRY, "no settings file");
  for (const settings of [
    {}, "not json", { packages: ["npm:pi-cursor-oauth-extras", "npm:other@1.0.0", "git:github.com/x/other"] },
    { packages: [{ source: "npm:pi-cursor-oauth", extensions: [] }] }, { extensions: ["-./pi-cursor-oauth"] },
  ]) assert.equal(configure(agentDir, settings), BUNDLED_CURSOR_ENTRY, JSON.stringify(settings));
  for (const settings of [
    { packages: ["npm:pi-cursor-oauth"] }, { packages: ["npm:pi-cursor-oauth@0.2.0"] }, { packages: [{ source: "npm:pi-cursor-oauth" }] },
    { packages: ["git:github.com/kenryu42/pi-cursor-oauth@v0.2.0"] }, { packages: ["https://github.com/kenryu42/pi-cursor-oauth.git"] },
    { packages: [path.relative(agentDir, BUNDLED_CURSOR_PACKAGE)] }, { extensions: [BUNDLED_CURSOR_ENTRY] },
  ]) assert.equal(configure(agentDir, settings), null, JSON.stringify(settings));
  configure(agentDir, {});
  assert.equal(configure(path.join(cwd, ".pi"), { packages: ["npm:pi-cursor-oauth"] }), null, "project settings");
  assert.equal(findInstalledCursorExtension(agentDir, cwd).scope, "project");
});

test("the notice appears only for an installed 0.2.0 without every fix", () => {
  const agentDir = fs.mkdtempSync(path.join(tmp, "agent-"));
  const dir = path.join(agentDir, "npm", "node_modules", "pi-cursor-oauth");
  assert.equal(cursorSetupNotice(agentDir, tmp), null, "bundled copy in use");
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-cursor-oauth@0.2.0"] }));
  assert.equal(cursorSetupNotice(agentDir, tmp), null, "configured but not on disk");
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
  const install = (version, code) => {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "pi-cursor-oauth", version }));
    fs.writeFileSync(path.join(dir, "dist", "index.js"), code);
    return cursorSetupNotice(agentDir, tmp);
  };
  const fixed = fs.readFileSync(BUNDLED_CURSOR_ENTRY, "utf8");
  assert.equal(install("0.2.0", fixed), null);
  assert.equal(install("0.3.0", "unknown newer release"), null);
  const { command } = install("0.2.0", fixed.replace("// Pi Studio: a tool call ends the current text block.", ""));
  assert.equal(command, `pi remove npm:pi-cursor-oauth && pi install "${BUNDLED_CURSOR_PACKAGE}"`);
});
