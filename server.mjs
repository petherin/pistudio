#!/usr/bin/env node
/**
 * Pi Studio — local Pi RPC host (Express + Node built-ins).
 * Spawns one `pi --mode rpc` subprocess per visual agent sprite, persists roster
 * (`agents.json`) and sessions (`.sessions/<id>/`), streams events over SSE, and
 * delegates pure logic to `./lib/*`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import express from "express";
import { isDirectLocalRequest } from "./lib/local-only.mjs";
import { PeerRelayPolicy } from "./lib/peer-relay-policy.mjs";
import { RelayApprovals } from "./lib/relay-approvals.mjs";
import { dataDir, isPackageInstall } from "./lib/data-dir.mjs";

import { appendDelta, consumeJsonlChunk, finishToolCall, normalizeHistoryMessages, replyText, syncParts, takeQueued } from "./lib/rpc-parser.mjs";
import { listModels, selectAgentModel, toModels } from "./lib/models.mjs";
import { bundledCursorExtension, cursorSetupNotice, findInstalledCursorExtension } from "./lib/cursor-extension.mjs";
import {
  normalizeAgentId,
  saveRosterFile,
  loadRosterFile,
  computeAgentPatch,
} from "./lib/roster.mjs";
import {
  readAuthFile,
  writeAuthFile,
  checkProviderAuth,
  loginCursorOAuth,
} from "./lib/auth.mjs";
import {
  loadTrackerSettings,
  saveTrackerSettings,
  resolveSafeTrackerPath,
  readTrackerFile,
} from "./lib/tracker.mjs";
import {
  loadCloudSettings,
  saveCloudSettings,
  publicCloudSettings,
  listCopilotCloudAgents,
  listClaudeCloudAgents,
  fetchGithubPrConversation,
  sendGithubPrFollowup,
  listCursorCloudAgents,
  fetchCursorCloudConversation,
  sendCursorCloudFollowup,
  listCustomCloudAgents,
  fetchCustomCloudConversation,
  sendCustomCloudFollowup,
  launchCursorCloudAgent,
  launchCopilotCloudAgent,
  launchClaudeCloudAgent,
  listGithubRepos,
  listGithubBranches,
  cloudAgentSummary,
} from "./lib/cloud-agents.mjs";
import { cloudSetupSteps } from "./lib/cloud-setup.mjs";
import {
  checkClaudeSetup,
  fetchClaudeTask,
  sendClaudeTaskFollowup,
  issueNumberFromUrl,
  loadClaudeTasks,
  saveClaudeTasks,
  quietMentions,
  normalizeClaudeTask,
} from "./lib/claude-tasks.mjs";
import {
  parseCloudAskDirectives,
  resolveAgentTarget,
  formatCloudRelayPreamble,
  AutoRelayBudget,
  relayReplyHint,
  mentionsAnyAgent,
  extractRelayHop,
  MAX_CLOUD_RELAY_HOPS,
} from "./lib/cloud-relay.mjs";
import {
  PeerPairingManager,
  loadPeerSettings,
  publicPeerSettings,
  validatePeerUrl,
  listPeerAgents,
  fetchPeerAgentConversation,
  sendPeerAgentMessage,
} from "./lib/peers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.PI_HOST || "127.0.0.1";
// Experimental, and off unless asked for: it needs Studio to be reachable from other machines.
const PEERS_ENABLED = process.env.PI_ENABLE_PEERS === "1";
const PI_BIN = process.env.PI_BIN || "pi";
const PI_INSTALL_COMMAND = "curl -fsSL https://pi.dev/install.sh | sh";
const GH_BIN = process.env.PI_GH_BIN || "gh";
const MESH_EXT = path.join(__dirname, "extensions", "agent-mesh.ts");
const PUBLIC_HTML = path.join(__dirname, "public", "index.html");
const PUBLIC_FAVICON = path.join(__dirname, "public", "favicon.svg");
const DEFAULT_CWD = process.env.PI_DEFAULT_CWD || process.cwd();
const DATA_DIR = dataDir(__dirname);
const SESSIONS_ROOT = process.env.PI_SESSIONS_ROOT || path.join(DATA_DIR, ".sessions");
const ROSTER_FILE = process.env.PI_ROSTER_FILE || path.join(DATA_DIR, "agents.json");
const SETTINGS_FILE = process.env.PI_SETTINGS_FILE || path.join(DATA_DIR, "settings.local.json");
if (isPackageInstall(__dirname)) fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
const PI_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const AUTH_FILE = process.env.PI_AUTH_FILE || path.join(PI_AGENT_DIR, "auth.json");

const HOMEBREW_NODE_BIN = "/opt/homebrew/opt/node/bin";
const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
const nodeTooOld = nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 19);
const hasHomebrewNode = fs.existsSync(path.join(HOMEBREW_NODE_BIN, "node"));
const SPAWN_PATH = nodeTooOld && hasHomebrewNode ? `${HOMEBREW_NODE_BIN}:${process.env.PATH || ""}` : process.env.PATH || "";
if (nodeTooOld && !hasHomebrewNode) {
  console.warn(
    `[Pi Studio] Warning: Node.js ${process.versions.node} detected. Pi 1.10+ requires Node >= 22.19.\n` +
      `            Run: nvm install 24 && nvm use 24 (or brew install node)`
  );
}

/** @type {Set<import("express").Response>} */
const sseClients = new Set();
/** @type {Array<{id:string, from:string, to:string, message:string, reply?:string, ts:number, status:string}>} */
const meshLog = [];
/** @type {Map<string, {agentId:string, req:any}>} */
const pendingUiRequests = new Map();

function formatSseFrame(event, payload) {
  const safeEvent = String(event).replace(/[^a-zA-Z0-9_-]/g, "");
  return `event: ${safeEvent}\ndata: ${encodeURIComponent(JSON.stringify(payload))}\n\n`;
}

function broadcast(event, payload) {
  const frame = Buffer.from(formatSseFrame(event, payload), "utf8");
  for (const res of sseClients) {
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

// Forget an agent's unanswered questions once its process can no longer receive the answer.
function dropUiRequests(agentId) {
  for (const [id, p] of pendingUiRequests) {
    if (p.agentId !== agentId) continue;
    pendingUiRequests.delete(id);
    broadcast("ui_dialog_closed", { id });
  }
}

/** Saved chats in a folder, newest first. */
function listSessionFiles(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => {
        const full = path.join(dir, f);
        const stat = fs.statSync(full);
        return { name: f, path: full, mtimeMs: stat.mtimeMs, size: stat.size };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return [];
  }
}

class PiRpcAgent {
  constructor(cfg) {
    this.id = cfg.id;
    this.name = cfg.name;
    this.role = cfg.role || "General Purpose";
    this.avatar = cfg.avatar || "bot";
    this.customAvatar = cfg.customAvatar || "";
    this.color = cfg.color || "#60a5fa";
    this.x = cfg.x ?? 220;
    this.y = cfg.y ?? 220;
    this.cwd = cfg.cwd || DEFAULT_CWD;
    this.tools = cfg.tools || "";
    this.noSkills = !!cfg.noSkills;
    this.noMcp = !!cfg.noMcp;
    this.systemPrompt = cfg.systemPrompt || "";
    this.provider = cfg.provider || "";
    this.modelId = cfg.modelId || "";
    this.thinkingLevel = cfg.thinkingLevel || "medium";
    this.steeringMode = "one-at-a-time";
    this.followUpMode = "one-at-a-time";
    this.status = "starting";
    this.activity = "Booting Pi...";
    this.lastError = null;
    this.sessionDir = path.join(SESSIONS_ROOT, this.id);
    this.sessionFile = null;
    this.stats = null;
    this.compacting = false;
    this._aborting = false;
    // Set when a reused name should not reopen the chat saved under it.
    this._startFresh = !!cfg.startFresh;
    this.messages = [];
    this.availableModels = [];
    this.commands = [];

    this._proc = null;
    this.running = false;
    this._buf = "";
    this._reqSeq = 0;
    this._pending = new Map();
    this._settledWaiters = [];
    this._meshQueue = Promise.resolve();
    this._endFallbackTimer = null;
    this._currentAssistantMsg = null;

    fs.mkdirSync(this.sessionDir, { recursive: true });
    this.start();
  }

  summary() {
    return {
      id: this.id,
      kind: "local",
      name: this.name,
      role: this.role,
      avatar: this.avatar,
      customAvatar: this.customAvatar,
      color: this.color,
      x: this.x,
      y: this.y,
      cwd: this.cwd,
      tools: this.tools,
      noSkills: this.noSkills,
      noMcp: this.noMcp,
      systemPrompt: this.systemPrompt,
      provider: this.provider,
      modelId: this.modelId,
      thinkingLevel: this.thinkingLevel,
      steeringMode: this.steeringMode,
      followUpMode: this.followUpMode,
      status: this.status,
      running: this.running,
      compacting: this.compacting,
      activity: this.activity,
      lastError: this.lastError,
      sessionFile: this.sessionFile,
      stats: this.stats,
      messageCount: this.messages.length,
    };
  }

  start() {
    const args = ["--mode", "rpc", "--session-dir", this.sessionDir, "-e", MESH_EXT];
    // The extension offers its models even when signed out, and Pi may then default to one.
    const usesCursor = this.provider === "cursor" || !!readAuthFile(AUTH_FILE).cursor;
    const cursorExt = usesCursor && bundledCursorExtension(PI_AGENT_DIR, this.cwd);
    if (cursorExt) args.push("-e", cursorExt);
    // Pi only writes the new session once it has a message, so stay fresh until then.
    if (this._startFresh && this.sessionFile && fs.existsSync(this.sessionFile)) this._startFresh = false;
    if (!this._startFresh && this.listSessionFiles().length > 0) args.push("--continue");
    // Cursor's live catalogue loads after CLI model resolution. Select it via RPC instead.
    const cursorModelId = this.provider === "cursor" ? this.modelId : "";
    const cursorMissing = cursorModelId && !cursorExt && !findInstalledCursorExtension(PI_AGENT_DIR, this.cwd);
    if (!cursorModelId) {
      if (this.provider && this.modelId) args.push("--provider", this.provider, "--model", this.modelId);
      else if (this.modelId) args.push("--model", this.modelId);
    }
    if (this.tools) args.push("--tools", this.tools);
    if (this.noSkills) args.push("--no-skills");
    if (this.noMcp) args.push("--no-mcp");

    const extraPrompt = this.systemPrompt ? `\n\nAdditional instructions:\n${this.systemPrompt}` : "";
    args.push(
      "--append-system-prompt",
      `You are "${this.name}" (agent id: "${this.id}"), role: ${this.role}. ` +
        `You are part of a visual multi-agent workspace. You can call list_agents to see other active agents ` +
        `and message_agent(to, message) to ask another agent for help. Keep responses concise.${extraPrompt}`
    );

    const proc = spawn(PI_BIN, args, {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PATH: SPAWN_PATH, PI_MESH_URL: `http://${["0.0.0.0", "::"].includes(HOST) ? "127.0.0.1" : HOST}:${PORT}`, PI_AGENT_ID: this.id },
    });
    this._proc = proc;
    this.running = true;
    // A dying Pi can break the pipe before "exit" fires; the exit handler reports it.
    proc.stdin.on("error", () => {});

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      const { records, errors, remainder } = consumeJsonlChunk(this._buf, chunk);
      this._buf = remainder;
      for (const e of errors) console.error(`[${this.id}] JSON parse error:`, e.error);
      for (const rec of records) this._handleRecord(rec);
    });

    // Pi tries to restore a Cursor model before the live catalogue loads, so its warning is expected until Studio selects the model below.
    let selectingCursorModel = !!cursorModelId;
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      const text = (selectingCursorModel ? chunk.replace(/^.*Could not restore model cursor\/.*$/gm, "") : chunk).trim();
      if (text && !text.includes("Failed to install native tool hack")) {
        console.error(`[${this.id} stderr]`, text.slice(0, 300));
      }
    });

    proc.on("error", (err) => {
      if (this._proc !== proc || !agents.has(this.id)) return;
      this.running = false;
      this.status = "error";
      // Node reports a missing cwd as if the binary were missing.
      this.lastError = !fs.existsSync(this.cwd)
        ? `Folder not found: ${this.cwd}`
        : err.code === "ENOENT"
          ? `Pi is not installed or not on PATH. Install it with: ${PI_INSTALL_COMMAND}, then restart Pi Studio.`
          : err.message;
      this.activity = "Could not start";
      this._failPending(err);
      broadcast("agent_update", this.summary());
    });

    proc.on("exit", (code, sig) => {
      if (this._proc !== proc || !agents.has(this.id)) return;
      this.running = false;
      this.status = "stopped";
      this.activity = "Stopped";
      this.lastError = `Pi stopped unexpectedly (${code === null ? sig : `exit code ${code}`})`;
      this._failPending(new Error(this.lastError));
      broadcast("agent_update", this.summary());
    });

    this._ready = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (this._proc !== proc || !this.running) throw new Error("Agent startup was interrupted");
      // Without the extension, Pi would send the sync command to another model as a chat message.
      if (cursorMissing) throw new Error("Cursor integration unavailable. Run npm install in the Pi Studio folder, then use Restart Pi.");
      if (cursorModelId) {
        await selectAgentModel((cmd) => this.sendCommand(cmd), "cursor", cursorModelId);
      }
    })().finally(() => { selectingCursorModel = false; });
    this._ready.then(() => {
      if (this._proc === proc) return this.refreshMetadata();
    }).catch((err) => {
      if (this._proc !== proc || !this.running) return;
      console.error(`[${this.id}] Model setup failed:`, err.message);
      this.status = "error";
      this.lastError = err.message;
      this.activity = "Model setup failed";
      broadcast("agent_update", this.summary());
    });
  }

  async refreshMetadata() {
    const proc = this._proc;
    try {
      await this._ready;
      if (this._proc !== proc) return;
      const st = await this.sendCommand({ type: "get_state" });
      if (st?.model) {
        this.provider = st.model.provider || this.provider;
        this.modelId = st.model.id || this.modelId;
      }
      if (st?.thinkingLevel) this.thinkingLevel = st.thinkingLevel;
      if (st?.steeringMode) this.steeringMode = st.steeringMode;
      if (st?.followUpMode) this.followUpMode = st.followUpMode;
      if (st?.sessionFile) this.sessionFile = st.sessionFile;

      const [, cmdsRes, statsRes, msgsRes] = await Promise.allSettled([
        this.loadModels(),
        this.sendCommand({ type: "get_commands" }),
        this.sendCommand({ type: "get_session_stats" }),
        this.messages.length === 0 ? this.sendCommand({ type: "get_messages" }) : Promise.resolve(null),
      ]);

      if (cmdsRes.status === "fulfilled") {
        this.commands = Array.isArray(cmdsRes.value?.commands)
          ? cmdsRes.value.commands
          : Array.isArray(cmdsRes.value)
            ? cmdsRes.value
            : [];
      }
      if (statsRes.status === "fulfilled") this.stats = statsRes.value;
      if (msgsRes.status === "fulfilled" && Array.isArray(msgsRes.value?.messages) && this.messages.length === 0) {
        this.messages = normalizeHistoryMessages(msgsRes.value.messages);
      }

      if (this.status === "starting") {
        this.status = "idle";
        this.activity = "Ready";
      }
      broadcast("agent_update", this.summary());
    } catch (err) {
      if (this._proc === proc && this.status === "starting") {
        this.status = "error";
        this.lastError = err.message;
        this.activity = "Startup error";
        broadcast("agent_update", this.summary());
      }
    }
  }

  async loadModels() {
    this.availableModels = toModels(await this.sendCommand({ type: "get_available_models" }));
  }

  sendCommand(cmd) {
    if (!this.running) return Promise.reject(new Error(`${this.name} is not running. Restart it first.`));
    const id = `r-${++this._reqSeq}`;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      this._proc.stdin.write(`${JSON.stringify({ ...cmd, id })}\n`);
    });
  }

  sendUiResponse(payload) {
    if (!this.running) return;
    this._proc.stdin.write(`${JSON.stringify({ type: "extension_ui_response", ...payload })}\n`);
  }

  _handleRecord(rec) {
    if (rec.type === "response" && rec.id && this._pending.has(rec.id)) {
      const { resolve, reject } = this._pending.get(rec.id);
      this._pending.delete(rec.id);
      if (rec.success) resolve(rec.data);
      else reject(new Error(rec.error || `Command ${rec.command} failed`));
      return;
    }

    if (rec.type === "extension_ui_request") {
      if (["select", "confirm", "input", "editor"].includes(rec.method) && rec.id) {
        pendingUiRequests.set(rec.id, { agentId: this.id, req: rec });
        broadcast("ui_dialog", { agentId: this.id, agentName: this.name, req: rec });
      } else if (rec.method === "notify") {
        broadcast("toast", { agentId: this.id, agentName: this.name, level: rec.notifyType || "info", message: rec.message || "" });
      } else if (rec.method === "setStatus" && rec.statusText) {
        this.activity = rec.statusText;
        broadcast("agent_update", this.summary());
      }
      return;
    }

    if (rec.type === "agent_start" || rec.type === "turn_start") {
      this.status = "thinking";
      this.activity = "Thinking...";
      this.lastError = null;
      broadcast("agent_update", this.summary());
      return;
    }

    if (rec.type === "auto_retry_start") {
      this._setActivity("thinking", `Retrying (${rec.attempt} of ${rec.maxAttempts})`);
      return;
    }

    if (rec.type === "auto_retry_end") {
      if (!rec.success && !this._aborting) this._setActivity("error", "Error", rec.finalError || this.lastError || "Pi gave up retrying");
      return;
    }

    if (rec.type === "compaction_start") {
      this._clearEndFallback();
      this._resumeAfterCompaction = this.status === "thinking" || this.status === "tool";
      this.compacting = true;
      this._setActivity("thinking", "Compacting context");
      return;
    }

    if (rec.type === "compaction_end") {
      this.compacting = false;
      const failed = !rec.result && !rec.aborted;
      if (rec.willRetry || (this._resumeAfterCompaction && !failed && !rec.aborted)) this._setActivity("thinking", "Thinking...");
      else if (failed && rec.reason === "overflow") this._setActivity("error", "Error", rec.errorMessage || "Could not compact the context");
      else {
        this._setActivity("idle", rec.result ? "Context compacted" : "Ready");
        // A manual compaction reports its own failure to the person who asked for it.
        if (failed && rec.reason !== "manual") broadcast("toast", { agentId: this.id, agentName: this.name, level: "error", message: rec.errorMessage || "Could not compact the context" });
      }
      return;
    }

    if (rec.type === "message_start" && rec.message?.role === "assistant") {
      this._startAssistantMsg();
      return;
    }

    if (rec.type === "message_update") {
      const { type: event, contentIndex, delta } = rec.assistantMessageEvent || {};
      const type = event === "text_delta" ? "text" : event === "thinking_delta" ? "thinking" : null;
      if (!type || typeof delta !== "string") return;
      if (!this._currentAssistantMsg) this._startAssistantMsg();
      const msg = this._currentAssistantMsg;
      const part = appendDelta(msg.parts, type, contentIndex, delta);
      this.status = "thinking";
      this.activity = type === "text" ? "Responding..." : "Thinking...";
      broadcast("chat_delta", { agentId: this.id, messageId: msg.id, part, type, delta });
      return;
    }

    if (rec.type === "tool_execution_start") {
      const toolName = rec.toolName || rec.name || "tool";
      this.status = "tool";
      this.activity = `Running ${toolName}`;
      if (this._currentAssistantMsg) {
        // Usually listed already: the finished message names its calls before Pi runs them.
        syncParts(this._currentAssistantMsg.parts, [{ type: "toolCall", id: rec.toolCallId, name: toolName, arguments: rec.args }]);
        broadcast("chat_message", { agentId: this.id, message: this._currentAssistantMsg });
      }
      broadcast("agent_update", this.summary());
      return;
    }

    if (rec.type === "tool_execution_end") {
      const toolName = rec.toolName || rec.name || "tool";
      this.status = "thinking";
      this.activity = rec.isError ? `${toolName} failed` : `Finished ${toolName}`;
      if (this._currentAssistantMsg) {
        const tc = this._currentAssistantMsg.parts.find((p) => p.type === "tool" && p.id === rec.toolCallId);
        if (tc) finishToolCall(tc, { ...rec, content: rec.result?.content });
        broadcast("chat_message", { agentId: this.id, message: this._currentAssistantMsg });
      }
      broadcast("agent_update", this.summary());
      return;
    }

    if (rec.type === "message_end" && rec.message?.role === "assistant") {
      if (this._currentAssistantMsg) {
        syncParts(this._currentAssistantMsg.parts, rec.message.content);
        this._currentAssistantMsg.streaming = false;
        broadcast("chat_message", { agentId: this.id, message: this._currentAssistantMsg });
      }
      if (rec.message.stopReason === "error" && rec.message.errorMessage) {
        this.status = "error";
        this.lastError = rec.message.errorMessage;
        this.activity = "Error";
        // Not announced yet: agent_end follows and says whether Pi will retry.
      }
      return;
    }

    if (rec.type === "agent_settled" || rec.type === "agent_end") {
      const lastText = replyText(this._currentAssistantMsg);
      if (this._currentAssistantMsg) {
        this._currentAssistantMsg.streaming = false;
        broadcast("chat_message", { agentId: this.id, message: this._currentAssistantMsg });
      }
      if (rec.type === "agent_end" && rec.willRetry) {
        this._clearEndFallback();
        this._setActivity("thinking", "Retrying");
        return;
      }
      if (this.status !== "error") {
        this.status = "idle";
        this.activity = "Ready";
      }
      broadcast("agent_update", this.summary());
      if (rec.type === "agent_settled") {
        this._clearEndFallback();
        this._flushSettled(lastText);
        this.sendCommand({ type: "get_session_stats" })
          .then((s) => {
            this.stats = s;
            broadcast("agent_update", this.summary());
          })
          .catch(() => {});
      } else if (rec.type === "agent_end" && this._settledWaiters.length > 0) {
        if (this._endFallbackTimer) clearTimeout(this._endFallbackTimer);
        this._endFallbackTimer = setTimeout(() => {
          this._endFallbackTimer = null;
          this._flushSettled(replyText(this._currentAssistantMsg) || lastText);
        }, 1200);
      }
    }
  }

  _setActivity(status, activity, lastError = null) {
    Object.assign(this, { status, activity, lastError });
    broadcast("agent_update", this.summary());
  }

  _clearEndFallback() {
    clearTimeout(this._endFallbackTimer);
    this._endFallbackTimer = null;
  }

  /** Swaps the whole chat, in every open tab. */
  _replaceMessages(messages) {
    this.messages = messages;
    broadcast("chat_replaced", { agentId: this.id, messages });
  }

  /** Stops the current work. Queued messages never reached the model, so they leave the chat and are returned. */
  async stop() {
    this._aborting = true;
    try {
      const queue = await this.sendCommand({ type: "clear_queue" }).catch(() => null);
      const { messages, text, images } = takeQueued(this.messages, [...(queue?.steering || []), ...(queue?.followUp || [])]);
      if (messages.length !== this.messages.length) this._replaceMessages(messages);
      await this.sendCommand({ type: "abort" });
      this._setActivity("idle", "Aborted");
      return { text, images };
    } finally {
      this._aborting = false;
    }
  }

  _startAssistantMsg() {
    const msg = { id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, role: "assistant", parts: [], ts: Date.now(), streaming: true };
    this._currentAssistantMsg = msg;
    this.messages.push(msg);
    broadcast("chat_message", { agentId: this.id, message: msg });
  }

  _flushSettled(reply) {
    for (const w of this._settledWaiters.splice(0)) w.resolve(reply);
  }

  _failPending(err) {
    for (const [, p] of this._pending) p.reject(err);
    this._pending.clear();
    this._rejectWaiters(err);
    dropUiRequests(this.id);
  }

  _rejectWaiters(err) {
    for (const w of this._settledWaiters.splice(0)) w.reject(err);
  }

  async sendMessage(message, { mode = "prompt", images = [], fromLabel = "You" } = {}) {
    if (!this.running) throw new Error(`${this.name} is not running. Restart it first.`);
    await this._ready;
    const userMsg = {
      id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role: "user",
      from: mode === "prompt" ? fromLabel : `${fromLabel} (${mode})`,
      text: images.length ? `${message} [+${images.length} image(s)]` : message,
      ts: Date.now(),
    };
    this.messages.push(userMsg);
    broadcast("chat_message", { agentId: this.id, message: userMsg });
    if (mode === "prompt") {
      this._currentAssistantMsg = null;
      this.status = "thinking";
      this.activity = fromLabel === "You" ? "Thinking..." : `Replying to ${fromLabel}...`;
      broadcast("agent_update", this.summary());
    }
    const cmd = { type: mode, message };
    if (images.length) cmd.images = images;
    return await this.sendCommand(cmd);
  }

  promptAndWait(message, opts = {}) {
    const run = () =>
      new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          const idx = this._settledWaiters.indexOf(waiter);
          if (idx >= 0) this._settledWaiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for ${this.id}`));
        }, 120_000);
        const waiter = {
          resolve: (reply) => {
            clearTimeout(timeout);
            resolve(reply);
          },
          reject: (err) => {
            clearTimeout(timeout);
            reject(err);
          },
        };
        this._settledWaiters.push(waiter);
        this.sendMessage(message, { ...opts, mode: "prompt" }).catch((err) => {
          const idx = this._settledWaiters.indexOf(waiter);
          if (idx >= 0) this._settledWaiters.splice(idx, 1);
          clearTimeout(timeout);
          reject(err);
        });
      });

    // Serialize concurrent mesh calls per target agent so each caller gets its own turn's reply.
    const next = this._meshQueue.then(run, run);
    this._meshQueue = next.catch(() => {});
    return next;
  }

  listSessionFiles() {
    return listSessionFiles(this.sessionDir);
  }

  restart() {
    this.dispose();
    this._proc = null;
    this._failPending(new Error(`${this.name} is restarting`));
    this._buf = "";
    this._currentAssistantMsg = null;
    this.compacting = false;
    this.lastError = null;
    this.status = "starting";
    this.activity = "Restarting Pi...";
    broadcast("agent_update", this.summary());
    this.start();
  }

  dispose() {
    this.running = false;
    if (this._proc && !this._proc.killed) this._proc.kill("SIGTERM");
  }
}

// Saved chats are private to this account. Closing the top folder also covers chats saved earlier.
fs.mkdirSync(SESSIONS_ROOT, { recursive: true, mode: 0o700 });
try {
  fs.chmodSync(SESSIONS_ROOT, 0o700);
} catch (err) {
  console.warn(`Could not make ${SESSIONS_ROOT} private: ${err.message}`);
}

/** @type {Map<string, PiRpcAgent>} */
const agents = new Map();
/** @type {Map<string, any>} */
const cloudAgents = new Map();
const cloudSyncState = { lastSyncAt: null, errors: {}, syncing: false };
let cloudSyncQueue = Promise.resolve();
const peerManager = new PeerPairingManager(SETTINGS_FILE);
const peerRelayPolicy = new PeerRelayPolicy(`${SETTINGS_FILE}.peer-relay.json`);
const relayedCloudMessageIds = new Set();
const autoRelayBudget = new AutoRelayBudget();
const relayApprovals = new RelayApprovals();
const AUTO_RELAY_PAUSED = "Not sent: automatic messages to this cloud agent are paused to stop a loop. Do not retry; a person can message it from Pi Studio.";
const seededCloudAgents = new Set();
const allAgentSummaries = () => [
  ...[...agents.values()].map((a) => a.summary()),
  ...[...cloudAgents.values()].map(cloudAgentSummary),
];
const saveRoster = () => saveRosterFile(ROSTER_FILE, agents.values());

function findFreeSpriteSpot(existingSprites, anchorX, anchorY) {
  const occupied = existingSprites.map((a) => ({ x: Number(a.x) || 0, y: Number(a.y) || 0 }));
  for (let row = 0; row < 20; row++) {
    for (let col = 0; col < 4; col++) {
      const x = anchorX + col * 235;
      const y = anchorY + row * 235;
      const collides = occupied.some((o) => Math.abs(o.x - x) < 190 && Math.abs(o.y - y) < 190);
      if (!collides) return { x, y };
    }
  }
  return { x: anchorX, y: anchorY + occupied.length * 235 };
}

function findCustomConnector(settings, connectorId) {
  return (settings.customConnectors || []).find((c) => c.id === connectorId) || null;
}

const peerConnections = () => (PEERS_ENABLED ? loadPeerSettings(SETTINGS_FILE).connections : []);

function findPeerConnection(peerId) {
  return peerConnections().find((c) => c.id === peerId) || null;
}

const CLAUDE_TASKS_FILE = `${SETTINGS_FILE}.claude-tasks.json`;
const ghOptions = () => ({ ghBin: GH_BIN, env: { ...process.env, PATH: SPAWN_PATH } });

async function fetchCloudConversation(cloud, settings) {
  if (cloud.cloudSource === "claude" && cloud.cloudMeta?.issueNumber) {
    const task = { repo: cloud.cloudMeta.repo, number: cloud.cloudMeta.issueNumber };
    return (await fetchClaudeTask(task, ghOptions())).agent;
  }
  if (cloud.cloudSource === "copilot" || cloud.cloudSource === "claude") {
    return await fetchGithubPrConversation(cloud, { ghBin: GH_BIN, env: { ...process.env, PATH: SPAWN_PATH } });
  }
  if (cloud.cloudSource === "cursor") {
    return await fetchCursorCloudConversation(cloud, settings);
  }
  if (cloud.cloudSource === "custom") {
    const conn = findCustomConnector(settings, cloud.connectorId || cloud.cloudMeta?.connectorId);
    if (!conn) throw new Error("Custom cloud platform is no longer configured.");
    return await fetchCustomCloudConversation(cloud, conn);
  }
  if (cloud.cloudSource === "peer") {
    const conn = findPeerConnection(cloud.peerId || cloud.cloudMeta?.peerId);
    if (!conn) throw new Error("Paired teammate is no longer connected.");
    return await fetchPeerAgentConversation(cloud, conn);
  }
  throw new Error(`Unsupported cloud source: ${cloud.cloudSource}`);
}

// GitHub takes a little while to start Claude, so look often just after writing to it.
const CLAUDE_CHECKS_MS = [15_000, 25_000, 35_000, 50_000, 70_000, 100_000, 150_000];
const isGithubAgent = (a) => a.cloudSource === "claude" || a.cloudSource === "copilot";

async function sendToCloudAgent(cloud, text, settings) {
  let updated;
  if (isGithubAgent(cloud)) text = quietMentions(text);
  if (cloud.cloudSource === "claude" && cloud.cloudMeta?.issueNumber) {
    updated = await sendClaudeTaskFollowup(cloud, text, ghOptions());
  } else if (cloud.cloudSource === "copilot" || cloud.cloudSource === "claude") {
    updated = await sendGithubPrFollowup(cloud, text, { ghBin: GH_BIN, env: { ...process.env, PATH: SPAWN_PATH } });
  } else if (cloud.cloudSource === "cursor") {
    updated = await sendCursorCloudFollowup(cloud, text, settings);
  } else if (cloud.cloudSource === "custom") {
    const conn = findCustomConnector(settings, cloud.connectorId || cloud.cloudMeta?.connectorId);
    if (!conn) throw new Error("Custom cloud platform is no longer configured.");
    updated = await sendCustomCloudFollowup(cloud, text, conn);
  } else if (cloud.cloudSource === "peer") {
    const conn = findPeerConnection(cloud.peerId || cloud.cloudMeta?.peerId);
    if (!conn) throw new Error("Paired teammate is no longer connected.");
    updated = await sendPeerAgentMessage(cloud, text, conn);
  } else {
    throw new Error(`Unsupported cloud source: ${cloud.cloudSource}`);
  }
  updated.x = cloud.x;
  updated.y = cloud.y;
  // Claude answers in under a minute, so look again before the regular sync.
  if (isGithubAgent(cloud)) for (const ms of CLAUDE_CHECKS_MS) setTimeout(() => syncCloudAgents().catch(() => {}), ms).unref();
  cloudAgents.set(cloud.id, updated);
  broadcast("agent_update", cloudAgentSummary(updated));
  broadcast("cloud_messages", { agentId: cloud.id, messages: updated.messages });
  return updated;
}

async function processCloudRelays(cloud, settings) {
  // Never auto-relay from a remote teammate's peer sprite (prevents transitive multi-hop chains across Studios).
  if (!cloud || cloud.kind !== "cloud" || cloud.cloudSource === "peer") return;
  const msgs = Array.isArray(cloud.messages) ? cloud.messages : [];
  // First time we see an existing cloud agent's history, mark old messages seen so we don't replay past chats.
  if (!seededCloudAgents.has(cloud.id)) {
    seededCloudAgents.add(cloud.id);
    for (const m of msgs) {
      if (m.id) relayedCloudMessageIds.add(`${cloud.id}:${m.id}`);
    }
    return;
  }

  const allTargets = new Map([...agents.entries(), ...cloudAgents.entries()]);

  for (const m of msgs) {
    if (m.role !== "assistant" || !m.id) continue;
    const key = `${cloud.id}:${m.id}`;
    if (relayedCloudMessageIds.has(key)) continue;
    const asks = parseCloudAskDirectives(m.text, allTargets, cloud.id);
    if (!asks.length) continue;
    relayedCloudMessageIds.add(key);

    const prevHop = extractRelayHop(m.text);
    if (prevHop >= MAX_CLOUD_RELAY_HOPS) continue;
    const nextHop = prevHop + 1;

    for (const ask of asks) {
      const target = resolveAgentTarget(allTargets, ask.target, cloud.id);
      if (!target || !peerRelayPolicy.allow(cloud.id, target)) continue;
      const entry = {
        id: `mesh-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        from: cloud.id,
        to: target.id,
        message: ask.message,
        ts: Date.now(),
        status: "in_flight",
      };
      meshLog.push(entry);
      broadcast("mesh_event", entry);
      try {
        if (target.kind === "cloud") {
          if (!autoRelayBudget.take(target.id)) {
            entry.reply = AUTO_RELAY_PAUSED;
            entry.status = "error";
            broadcast("mesh_event", entry);
            continue;
          }
          const hopTag = `[Relay hop ${nextHop}/${MAX_CLOUD_RELAY_HOPS}]`;
          const forwarded =
            `[Message from cloud agent "${cloud.name}" (${cloud.id})] ${hopTag}:\n${ask.message}` +
            `\n\n${relayReplyHint(cloud.name, cloud.id, { github: isGithubAgent(target) })}`;
          await sendToCloudAgent(target, forwarded, settings);
          entry.reply = `Relayed to ${target.name} (${target.cloudMeta?.sourceLabel || "Cloud"}).`;
          entry.status = "done";
          broadcast("mesh_event", entry);
        } else {
          // A person decides before anything from the cloud reaches an agent on this machine.
          const held = {
            id: entry.id,
            from: cloud.id,
            fromName: cloud.name,
            to: target.id,
            toName: target.name,
            message: ask.message,
            // For a GitHub agent every post starts a new run, so only answer a real question.
            sendsReply: !isGithubAgent(cloud) || !!ask.expectsReply,
            postsPublicly: isGithubAgent(cloud),
          };
          if (relayApprovals.hold(held)) {
            entry.status = "pending";
            entry.reply = "Waiting for your approval";
            broadcast("relay_pending", held);
          } else {
            entry.status = "error";
            entry.reply = "Not sent: too many messages from this agent are already waiting for approval.";
          }
          broadcast("mesh_event", entry);
        }
      } catch (err) {
        entry.status = "error";
        entry.reply = err instanceof Error ? err.message : String(err);
        broadcast("mesh_event", entry);
      }
    }
  }
}

/** Hands an approved cloud message to its local agent, and sends the answer back where one is wanted. */
async function deliverToLocal(held, entry) {
  try {
    const target = agents.get(held.to);
    if (!target) throw new Error(`${held.toName} is no longer on the mat.`);
    if (!peerRelayPolicy.allow(held.from, target)) throw new Error("Not sent: a teammate has written in this conversation.");
    const reply = await target.promptAndWait(`[Message from cloud agent "${held.fromName}" (${held.from})]:\n${held.message}`, {
      fromLabel: held.fromName,
    });
    const cloud = cloudAgents.get(held.from);
    if (cloud && held.sendsReply && autoRelayBudget.take(cloud.id)) {
      await sendToCloudAgent(cloud, `[Reply from local agent "${target.name}" (${target.id})]:\n${reply}`, loadCloudSettings(SETTINGS_FILE));
    }
    entry.reply = reply;
    entry.status = "done";
  } catch (err) {
    entry.status = "error";
    entry.reply = err instanceof Error ? err.message : String(err);
  }
  broadcast("mesh_event", entry);
}

function syncCloudAgents() {
  const next = cloudSyncQueue.then(runCloudSync, runCloudSync);
  cloudSyncQueue = next.catch(() => {});
  return next;
}

async function runCloudSync() {
  cloudSyncState.syncing = true;
  const settings = loadCloudSettings(SETTINGS_FILE);
  const nextIds = new Set();
  const errors = {};
  const discovered = [];

  if (settings.copilotEnabled) {
    try {
      const list = await listCopilotCloudAgents(settings, { ghBin: GH_BIN, env: { ...process.env, PATH: SPAWN_PATH } });
      for (const item of list) {
        try {
          const full = await fetchGithubPrConversation(item, { ghBin: GH_BIN, env: { ...process.env, PATH: SPAWN_PATH } });
          full.x = item.x;
          full.y = item.y;
          discovered.push(full);
        } catch {
          discovered.push(item);
        }
      }
    } catch (err) {
      errors.copilot = err instanceof Error ? err.message : String(err);
    }
  }
  if (settings.claudeEnabled) {
    // Pull requests that already have an agent because Studio launched their issue.
    const taskPrs = new Set();
    const closed = [];
    for (const task of loadClaudeTasks(CLAUDE_TASKS_FILE)) {
      try {
        const result = await fetchClaudeTask(task, ghOptions());
        if (result.closed) closed.push(task);
        else discovered.push(result.agent);
        const { repo, prNumber } = result.agent.cloudMeta;
        if (prNumber) taskPrs.add(`${repo}#${prNumber}`.toLowerCase());
      } catch (err) {
        // A deleted issue will never load again, so forget it.
        if (/HTTP (404|410)/.test(err?.message)) closed.push(task);
        else errors.claude = err instanceof Error ? err.message : String(err);
      }
    }
    if (closed.length) {
      const done = new Set(closed.map((t) => `${t.repo}#${t.number}`));
      saveClaudeTasks(CLAUDE_TASKS_FILE, loadClaudeTasks(CLAUDE_TASKS_FILE).filter((t) => !done.has(`${t.repo}#${t.number}`)));
    }
    try {
      const list = await listClaudeCloudAgents(settings, { ghBin: GH_BIN, env: { ...process.env, PATH: SPAWN_PATH } });
      for (const item of list) {
        if (taskPrs.has(`${item.cloudMeta.repo}#${item.cloudMeta.prNumber}`.toLowerCase())) continue;
        try {
          const full = await fetchGithubPrConversation(item, { ghBin: GH_BIN, env: { ...process.env, PATH: SPAWN_PATH } });
          full.x = item.x;
          full.y = item.y;
          discovered.push(full);
        } catch {
          discovered.push(item);
        }
      }
    } catch (err) {
      errors.claude = err instanceof Error ? err.message : String(err);
    }
  }
  if (settings.cursorEnabled) {
    try {
      const list = await listCursorCloudAgents(settings);
      for (const item of list) {
        try {
          const full = await fetchCursorCloudConversation(item, settings);
          full.x = item.x;
          full.y = item.y;
          discovered.push(full);
        } catch {
          discovered.push(item);
        }
      }
    } catch (err) {
      errors.cursor = err instanceof Error ? err.message : String(err);
    }
  }
  for (const conn of settings.customConnectors || []) {
    if (!conn.enabled) continue;
    try {
      const list = await listCustomCloudAgents(conn, settings);
      for (const item of list) {
        try {
          const full = await fetchCustomCloudConversation(item, conn);
          full.x = item.x;
          full.y = item.y;
          discovered.push(full);
        } catch {
          discovered.push(item);
        }
      }
    } catch (err) {
      errors[conn.name] = err instanceof Error ? err.message : String(err);
    }
  }
  const connections = peerConnections();
  for (const conn of connections) {
    if (!conn.enabled) continue;
    try {
      const list = await listPeerAgents(conn);
      discovered.push(...list);
    } catch (err) {
      errors[`peer:${conn.name}`] = err instanceof Error ? err.message : String(err);
    }
  }

  const locals = [...agents.values()];
  const anchorX = locals.length ? Math.max(...locals.map((a) => a.x || 200)) + 235 : 220;
  const anchorY = locals.length ? Math.min(...locals.map((a) => a.y || 200)) : 200;

  for (const item of discovered) {
    nextIds.add(item.id);
    const prev = cloudAgents.get(item.id);
    if (prev) {
      item.x = prev.x;
      item.y = prev.y;
      if (prev.messages?.length && (!item.messages?.length || prev.messages.length > item.messages.length)) {
        item.messages = prev.messages;
        item.messageCount = prev.messages.length;
      }
      const prevSig = `${prev.messages?.length || 0}:${prev.messages?.at(-1)?.id || ""}:${prev.messages?.at(-1)?.text?.length || 0}`;
      const nextSig = `${item.messages?.length || 0}:${item.messages?.at(-1)?.id || ""}:${item.messages?.at(-1)?.text?.length || 0}`;
      cloudAgents.set(item.id, item);
      broadcast("agent_update", cloudAgentSummary(item));
      if (nextSig !== prevSig) {
        broadcast("cloud_messages", { agentId: item.id, messages: item.messages });
      }
    } else {
      const spot = findFreeSpriteSpot([...agents.values(), ...cloudAgents.values()], anchorX, anchorY);
      item.x = spot.x;
      item.y = spot.y;
      cloudAgents.set(item.id, item);
      broadcast("agent_added", cloudAgentSummary(item));
    }
  }

  const enabledCustomIds = new Set((settings.customConnectors || []).filter((c) => c.enabled).map((c) => c.id));
  const enabledPeerIds = new Set(connections.filter((c) => c.enabled).map((c) => c.id));
  for (const [id, prev] of [...cloudAgents.entries()]) {
    const sourceDisabled =
      (prev.cloudSource === "copilot" && !settings.copilotEnabled) ||
      (prev.cloudSource === "claude" && !settings.claudeEnabled) ||
      (prev.cloudSource === "cursor" && !settings.cursorEnabled) ||
      (prev.cloudSource === "custom" && !enabledCustomIds.has(prev.connectorId || prev.cloudMeta?.connectorId)) ||
      (prev.cloudSource === "peer" && !enabledPeerIds.has(prev.peerId || prev.cloudMeta?.peerId));
    const errKey =
      prev.cloudSource === "custom"
        ? prev.cloudMeta?.sourceLabel
        : prev.cloudSource === "peer"
          ? `peer:${prev.ownerName}`
          : prev.cloudSource;
    const sourceErrored = !!errors[errKey];
    const authRevoked = prev.cloudSource === "peer" && /revoked|unauthorized|401|403/i.test(String(errors[errKey] || ""));
    if (!nextIds.has(id) && (sourceDisabled || authRevoked || !sourceErrored)) {
      cloudAgents.delete(id);
      broadcast("agent_removed", { id });
    }
  }

  for (const c of [...cloudAgents.values()]) {
    await processCloudRelays(c, settings).catch(() => {});
  }

  cloudSyncState.errors = errors;
  cloudSyncState.lastSyncAt = Date.now();
  cloudSyncState.syncing = false;
  return cloudSyncState;
}
// Studio only reports setup problems; Pi's settings are shared by every Pi session on this machine.
const cursorNotice = () =>
  [...agents.values()].filter((a) => a.provider === "cursor").map((a) => cursorSetupNotice(PI_AGENT_DIR, a.cwd)).find(Boolean) || null;

function spawnAgent(cfg, { persist = true } = {}) {
  const id = cfg.id || normalizeAgentId(cfg.name);
  if (agents.has(id)) throw new Error(`Agent "${id}" already exists`);
  const agent = new PiRpcAgent({ ...cfg, id });
  agents.set(id, agent);
  if (persist) saveRoster();
  broadcast("agent_added", agent.summary());
  return agent;
}

(function initRoster() {
  try {
    const { existed, entries } = loadRosterFile(ROSTER_FILE);
    for (const cfg of entries) spawnAgent(cfg, { persist: false });
    if (!existed) saveRoster();
  } catch (err) {
    console.error("Roster init error:", err.message);
  }
})();

const app = express();
app.disable("x-powered-by");
// Express refuses files under a hidden folder by default, and npx installs Studio in ~/.npm.
const SEND_FROM_ANYWHERE = { dotfiles: "allow" };
const ALLOWED_ORIGINS = new Set([`http://${HOST}:${PORT}`, `http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
const isLoopback = (addr) => addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  // Another website must not load Studio in a hidden frame and trick someone into clicking it.
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
  if (PEERS_ENABLED && req.path.startsWith("/api/peer/")) return next();
  // These routes have no password and can run commands, so they answer only to this machine. A proxy or tunnel here
  // makes strangers look local, and a website can point its own name at 127.0.0.1; both usually show in the headers.
  if (!isLoopback(req.socket?.remoteAddress) || !isDirectLocalRequest(req.headers)) {
    return res.status(403).json({ error: "Pi Studio only answers requests made directly on this machine, at http://127.0.0.1 or http://localhost. It must not be put behind a proxy or tunnel." });
  }
  next();
});
app.use((req, res, next) => {
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    const origin = req.headers.origin;
    const secFetchSite = req.headers["sec-fetch-site"];
    if ((origin && !ALLOWED_ORIGINS.has(origin)) || secFetchSite === "cross-site") {
      return res.status(403).json({ error: "Cross-origin requests are forbidden" });
    }
  }
  next();
});
app.use(["/api/peer", "/api/peers"], (_req, res, next) => {
  if (!PEERS_ENABLED) return res.status(404).json({ error: "Teammate pairing is turned off." });
  next();
});
app.use(express.json({ limit: "10mb" }));

app.get("/favicon.svg", (_req, res) => {
  res.type("image/svg+xml").sendFile(PUBLIC_FAVICON, SEND_FROM_ANYWHERE);
});

app.get("/", (_req, res) => {
  res.sendFile(PUBLIC_HTML, SEND_FROM_ANYWHERE);
});

app.get("/api/events", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  sseClients.add(res);
  res.write(
    formatSseFrame("init", {
      agents: allAgentSummaries(),
      meshLog: meshLog.slice(-50),
      defaultCwd: DEFAULT_CWD,
      cursorNotice: cursorNotice(),
      pendingDialogs: [...pendingUiRequests.values()].map(({ agentId, req }) => ({ agentId, agentName: agents.get(agentId)?.name || agentId, req })),
      peersEnabled: PEERS_ENABLED,
      pendingPeerRequests: peerManager.listPending(),
      pendingRelays: relayApprovals.list(),
    })
  );
  req.on("close", () => sseClients.delete(res));
});

app.get("/api/agents", (_req, res) => {
  res.json({ agents: allAgentSummaries() });
});

// Agents call this. Titles, branches and activity of cloud agents can be written by strangers, so they stay out.
app.get("/api/mesh/agents", (_req, res) => {
  res.json({
    agents: allAgentSummaries().map((a) =>
      a.kind === "cloud" ? { id: a.id, name: a.name, kind: a.kind, role: a.cloudMeta?.sourceLabel || "Cloud", provider: a.provider, status: a.status } : a
    ),
  });
});

app.get("/api/relays", (_req, res) => {
  res.json({ pending: relayApprovals.list() });
});

app.post("/api/relays/:id", (req, res) => {
  if (typeof req.body?.approve !== "boolean") return res.status(400).json({ error: "approve must be true or false" });
  const held = relayApprovals.take(req.params.id);
  if (!held) return res.status(404).json({ error: "That message is no longer waiting." });
  broadcast("relay_closed", { id: held.id });
  const entry = meshLog.find((e) => e.id === held.id) || { ...held, ts: Date.now() };
  if (req.body.approve) {
    entry.status = "in_flight";
    broadcast("mesh_event", entry);
    deliverToLocal(held, entry);
  } else {
    entry.status = "error";
    entry.reply = "You discarded this message.";
    broadcast("mesh_event", entry);
  }
  res.json({ ok: true });
});

// With no agents to ask, a Pi that saves nothing is started just to list its models.
async function listModelsWithoutAgents() {
  const cursorExt = readAuthFile(AUTH_FILE).cursor && bundledCursorExtension(PI_AGENT_DIR, DEFAULT_CWD);
  const proc = spawn(PI_BIN, ["--mode", "rpc", "--no-session", ...(cursorExt ? ["-e", cursorExt] : [])], {
    cwd: DEFAULT_CWD,
    stdio: ["pipe", "pipe", "ignore"],
    env: { ...process.env, PATH: SPAWN_PATH },
  });
  const pending = new Map();
  let buf = "";
  proc.stdin.on("error", () => {});
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    const { records, remainder } = consumeJsonlChunk(buf, chunk);
    buf = remainder;
    for (const r of records) {
      if (r.type !== "response") continue;
      if (r.success) pending.get(r.id)?.resolve(r.data); else pending.get(r.id)?.reject(new Error(r.error));
    }
  });
  const send = (cmd) => new Promise((resolve, reject) => {
    const id = String(pending.size);
    pending.set(id, { resolve, reject });
    proc.stdin.write(JSON.stringify({ id, ...cmd }) + "\n");
  });
  const ended = new Promise((_, reject) => {
    proc.on("error", reject);
    proc.on("exit", () => reject(new Error("Pi stopped before listing its models")));
  });
  const timer = setTimeout(() => proc.kill("SIGKILL"), 15_000);
  try {
    return await Promise.race([listModels(send), ended]);
  } finally {
    clearTimeout(timer);
    proc.kill();
  }
}

// Models depend on sign-ins rather than on the agent, so running agents can answer for one not added yet.
app.get("/api/models", async (_req, res) => {
  const running = [...agents.values()].filter((a) => a.running);
  // An agent that is slow to answer still offers the models it last reported.
  await Promise.race([Promise.allSettled(running.map((a) => a.loadModels())), new Promise((r) => setTimeout(r, 2000))]);
  const models = new Map(running.flatMap((a) => a.availableModels).map((m) => [`${m.provider}/${m.id}`, m]));
  res.json({ models: models.size ? [...models.values()] : await listModelsWithoutAgents() });
});

app.post("/api/agents", (req, res) => {
  const body = req.body || {};
  // Accept a folder as people paste it, and say so now if it isn't there.
  const cwd = String(body.cwd || "").trim().replace(/^~(?=$|[\\/])/, os.homedir()) || DEFAULT_CWD;
  if (body.cwd && !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    return res.status(400).json({ error: `Folder not found: ${cwd}` });
  }
  const agent = spawnAgent({
    id: normalizeAgentId(body.id || body.name),
    name: body.name || "Agent",
    role: body.role || "General Purpose",
    avatar: body.avatar || "bot",
    customAvatar: body.customAvatar || "",
    color: body.color || "#38bdf8",
    provider: body.provider || "",
    modelId: body.modelId || "",
    cwd,
    tools: body.tools || "",
    noSkills: !!body.noSkills,
    noMcp: !!body.noMcp,
    systemPrompt: body.systemPrompt || "",
    startFresh: !!body.startFresh,
    x: 160 + Math.floor(Math.random() * 380),
    y: 140 + Math.floor(Math.random() * 220),
  });
  res.status(201).json({ agent: agent.summary() });
});

// Chats are saved by agent id, so a new agent with a removed agent's name would pick up where that one left off.
app.get("/api/saved-chats", (req, res) => {
  const id = normalizeAgentId(req.query.name);
  const files = agents.has(id) ? [] : listSessionFiles(path.join(SESSIONS_ROOT, id));
  res.json({ count: files.length, lastUsed: files[0]?.mtimeMs || null });
});

app.post("/api/ui-dialog/respond", (req, res) => {
  const body = req.body || {};
  const pending = pendingUiRequests.get(body.id);
  if (!pending) return res.status(404).json({ error: "Dialog expired" });
  pendingUiRequests.delete(body.id);
  broadcast("ui_dialog_closed", { id: body.id });
  agents.get(pending.agentId)?.sendUiResponse(body);
  res.json({ ok: true });
});

function requireAgent(req, res, next) {
  const agent = agents.get(req.params.id);
  if (!agent) return res.status(404).json({ error: "Agent not found" });
  req.agent = agent;
  next();
}

const SAFE_AGENT_ID_RE = /^[a-zA-Z0-9_-]{1,96}$/;
function safeAgentId(raw) {
  const s = String(raw || "");
  return SAFE_AGENT_ID_RE.test(s) ? s : null;
}

app.get("/api/agents/:id", async (req, res) => {
  const agentId = safeAgentId(req.params.id);
  if (!agentId) return res.status(400).json({ error: "Invalid agent id" });
  const cloud = cloudAgents.get(agentId);
  if (cloud) {
    try {
      const settings = loadCloudSettings(SETTINGS_FILE);
      const fresh = await fetchCloudConversation(cloud, settings);
      fresh.x = cloud.x;
      fresh.y = cloud.y;
      cloudAgents.set(cloud.id, fresh);
      broadcast("agent_update", cloudAgentSummary(fresh));
      processCloudRelays(fresh, settings).catch(() => {});
      return res.json({ agent: cloudAgentSummary(fresh), messages: fresh.messages, models: [], commands: [], sessions: [] });
    } catch (err) {
      return res.json({
        agent: cloudAgentSummary(cloud),
        messages: cloud.messages || [],
        models: [],
        commands: [],
        sessions: [],
        cloudError: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const agent = agents.get(agentId);
  if (!agent) return res.status(404).json({ error: "Agent not found" });
  await agent.refreshMetadata().catch(() => {});
  res.json({
    agent: agent.summary(),
    messages: agent.messages,
    models: agent.availableModels,
    commands: agent.commands,
    sessions: agent.listSessionFiles(),
  });
});

app.patch("/api/agents/:id", requireAgent, (req, res) => {
  const { agent } = req;
  const { next, needsRestart } = computeAgentPatch(agent, req.body || {}, DEFAULT_CWD);
  Object.assign(agent, next);
  saveRoster();
  if (needsRestart) agent.restart();
  else broadcast("agent_update", agent.summary());
  res.json({ ok: true, restarted: needsRestart, agent: agent.summary() });
});

app.delete("/api/agents/:id", requireAgent, (req, res) => {
  const { agent } = req;
  agent.dispose();
  agent._failPending(new Error(`${agent.name} was removed`));
  agents.delete(agent.id);
  saveRoster();
  broadcast("agent_removed", { id: agent.id });
  res.json({ ok: true });
});

app.post("/api/agents/:id/prompt", async (req, res) => {
  const body = req.body || {};
  if (!body.message) return res.status(400).json({ error: "message required" });
  const cloud = cloudAgents.get(req.params.id);
  if (cloud) {
    const settings = loadCloudSettings(SETTINGS_FILE);
    let outgoing = String(body.message);
    const allTargets = [...agents.values(), ...cloudAgents.values()];
    if (allTargets.length > 1 && mentionsAnyAgent(outgoing, allTargets, cloud.id)) {
      outgoing += formatCloudRelayPreamble(allTargets, cloud.id, { github: isGithubAgent(cloud) });
    }
    autoRelayBudget.reset(cloud.id);
    const updated = await sendToCloudAgent(cloud, outgoing, settings);
    return res.json({ ok: true, agent: cloudAgentSummary(updated), messages: updated.messages });
  }
  const agent = agents.get(req.params.id);
  if (!agent) return res.status(404).json({ error: "Agent not found" });
  const mode = ["prompt", "steer", "follow_up"].includes(body.mode) ? body.mode : "prompt";
  if (mode === "prompt" && body.message.startsWith("!") && body.message.length > 1) {
    const command = body.message.slice(1).trim();
    const userMsg = { id: `u-${Date.now()}`, role: "user", from: "You (!bash)", text: body.message, ts: Date.now() };
    agent.messages.push(userMsg);
    broadcast("chat_message", { agentId: agent.id, message: userMsg });
    const out = await agent.sendCommand({ type: "bash", command });
    const resMsg = { id: `m-${Date.now()}`, role: "assistant", text: out?.output || JSON.stringify(out, null, 2), ts: Date.now() };
    agent.messages.push(resMsg);
    broadcast("chat_message", { agentId: agent.id, message: resMsg });
    return res.json({ ok: true, data: out });
  }
  const data = await agent.sendMessage(body.message, { mode, images: body.images || [] });
  res.json({ ok: true, data });
});

app.post("/api/agents/:id/abort", requireAgent, async (req, res) => {
  res.json({ ok: true, restored: await req.agent.stop() });
});

app.post("/api/agents/:id/restart", requireAgent, (req, res) => {
  req.agent.restart();
  broadcast("cursor_notice", { notice: cursorNotice() });
  res.json({ ok: true });
});

app.post("/api/agents/:id/model", requireAgent, async (req, res) => {
  const { agent } = req;
  const body = req.body || {};
  // A failed startup selection must still allow the user to choose a valid model.
  await agent._ready.catch(() => {});
  const data = await selectAgentModel((cmd) => agent.sendCommand(cmd), body.provider, body.modelId);
  agent.provider = data?.provider || body.provider;
  agent.modelId = data?.id || body.modelId;
  agent._ready = Promise.resolve();
  if (agent.status === "error") {
    agent.status = "idle";
    agent.activity = "Ready";
    agent.lastError = null;
  }
  saveRoster();
  broadcast("agent_update", agent.summary());
  res.json({ ok: true, model: data });
});

app.post("/api/agents/:id/thinking", requireAgent, async (req, res) => {
  const { agent } = req;
  const body = req.body || {};
  await agent.sendCommand({ type: "set_thinking_level", level: body.level });
  agent.thinkingLevel = body.level;
  saveRoster();
  broadcast("agent_update", agent.summary());
  res.json({ ok: true });
});

app.post("/api/agents/:id/queue-modes", requireAgent, async (req, res) => {
  const { agent } = req;
  const body = req.body || {};
  if (body.steeringMode) {
    await agent.sendCommand({ type: "set_steering_mode", mode: body.steeringMode });
    agent.steeringMode = body.steeringMode;
  }
  if (body.followUpMode) {
    await agent.sendCommand({ type: "set_follow_up_mode", mode: body.followUpMode });
    agent.followUpMode = body.followUpMode;
  }
  broadcast("agent_update", agent.summary());
  res.json({ ok: true });
});

app.post("/api/agents/:id/compact", requireAgent, async (req, res) => {
  const { agent } = req;
  const body = req.body || {};
  const cmd = body.customInstructions ? { type: "compact", customInstructions: body.customInstructions } : { type: "compact" };
  const data = await agent.sendCommand(cmd);
  await agent.refreshMetadata().catch(() => {});
  res.json({ ok: true, data });
});

app.post("/api/agents/:id/new-session", requireAgent, async (req, res) => {
  const { agent } = req;
  const data = await agent.sendCommand({ type: "new_session" });
  if (!data?.cancelled) {
    agent._replaceMessages([]);
    agent._currentAssistantMsg = null;
    await agent.refreshMetadata().catch(() => {});
  }
  res.json({ ok: true, data });
});

app.post("/api/agents/:id/switch-session", requireAgent, async (req, res) => {
  const { agent } = req;
  const body = req.body || {};
  const data = await agent.sendCommand({ type: "switch_session", sessionPath: body.sessionPath });
  if (!data?.cancelled) {
    const hist = await agent.sendCommand({ type: "get_messages" }).catch(() => null);
    agent._currentAssistantMsg = null;
    agent._replaceMessages(normalizeHistoryMessages(hist?.messages));
    await agent.refreshMetadata().catch(() => {});
  }
  res.json({ ok: true, data, messages: agent.messages });
});

app.get("/api/agents/:id/fork-messages", requireAgent, async (req, res) => {
  res.json({ ok: true, data: await req.agent.sendCommand({ type: "get_fork_messages" }) });
});

app.post("/api/agents/:id/fork", requireAgent, async (req, res) => {
  const { agent } = req;
  const data = await agent.sendCommand({ type: "fork", entryId: req.body?.entryId });
  if (!data?.cancelled) {
    const hist = await agent.sendCommand({ type: "get_messages" });
    agent._currentAssistantMsg = null;
    agent._replaceMessages(normalizeHistoryMessages(hist?.messages));
  }
  await agent.refreshMetadata().catch(() => {});
  res.json({ ok: true, data });
});

app.post("/api/agents/:id/position", (req, res) => {
  const cloud = cloudAgents.get(req.params.id);
  if (cloud) {
    cloud.x = Number(req.body?.x) || cloud.x;
    cloud.y = Number(req.body?.y) || cloud.y;
    broadcast("agent_update", cloudAgentSummary(cloud));
    return res.json({ ok: true });
  }
  const agent = agents.get(req.params.id);
  if (!agent) return res.status(404).json({ error: "Agent not found" });
  agent.x = Number(req.body?.x) || agent.x;
  agent.y = Number(req.body?.y) || agent.y;
  saveRoster();
  broadcast("agent_update", agent.summary());
  res.json({ ok: true });
});

app.post("/api/demo", async (_req, res) => {
  const list = [...agents.values()];
  if (list.length < 2) return res.status(400).json({ error: "Need at least 2 agents on the canvas for a team demo." });
  const [a, b] = list;
  await a.sendMessage(
    `Use the message_agent tool to send a short friendly greeting to agent "${b.id}" (${b.name}) and ask them what model and working directory they are running on, then summarize their reply in one sentence.`,
    { mode: "prompt", fromLabel: "Demo" }
  );
  res.json({ ok: true, from: a.id, to: b.id });
});

app.post("/api/mesh/send", async (req, res) => {
  const body = req.body || {};
  const from = agents.get(body.from) || cloudAgents.get(body.from);
  const target = agents.get(body.to);
  const cloudTarget = !target ? cloudAgents.get(body.to) : null;
  if (!target && !cloudTarget) {
    const allIds = [...agents.keys(), ...cloudAgents.keys()];
    return res.status(404).json({ ok: false, error: `Unknown target agent "${body.to}". Active IDs: ${allIds.join(", ")}` });
  }
  const entry = {
    id: `mesh-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    from: body.from,
    to: body.to,
    message: body.message,
    ts: Date.now(),
    status: "in_flight",
  };
  meshLog.push(entry);
  broadcast("mesh_event", entry);
  try {
    if (cloudTarget) {
      if (!autoRelayBudget.take(cloudTarget.id)) {
        entry.reply = AUTO_RELAY_PAUSED;
        entry.status = "error";
        broadcast("mesh_event", entry);
        return res.json({ ok: false, error: AUTO_RELAY_PAUSED });
      }
      const settings = loadCloudSettings(SETTINGS_FILE);
      const bridgedText =
        `[Message from local agent "${from?.name || body.from}" (${body.from})]:\n${body.message}` +
        `\n\n${relayReplyHint(from?.name || body.from, body.from, { github: isGithubAgent(cloudTarget) })}`;
      await sendToCloudAgent(cloudTarget, bridgedText, settings);
      const reply = `Delivered follow-up to cloud agent "${cloudTarget.name}" (${cloudTarget.cloudMeta?.sourceLabel || "Cloud"}). It works asynchronously; any reply addressed to you will be relayed back by Pi Studio.`;
      entry.reply = reply;
      entry.status = "done";
      broadcast("mesh_event", entry);
      return res.json({ ok: true, reply });
    }
    const reply = await target.promptAndWait(
      `[Message from agent "${from?.name || body.from}" (${body.from})]:\n${body.message}`,
      { fromLabel: from?.name || body.from }
    );
    entry.reply = reply;
    entry.status = "done";
    broadcast("mesh_event", entry);
    res.json({ ok: true, reply });
  } catch (err) {
    entry.status = "error";
    entry.reply = err instanceof Error ? err.message : String(err);
    broadcast("mesh_event", entry);
    res.status(500).json({ ok: false, error: entry.reply });
  }
});

app.get("/api/auth/providers", async (_req, res) => {
  const firstAgent = [...agents.values()][0];
  const discovered = new Set(["github-copilot", "openai", "openai-codex", "anthropic", "google-ai-ultra", "cursor"]);
  for (const model of firstAgent?.availableModels || []) {
    if (model.provider) discovered.add(model.provider);
  }
  const checks = await Promise.all(
    [...discovered].sort().map((p) => checkProviderAuth(p, { piBin: PI_BIN, spawnPath: SPAWN_PATH, authFilePath: AUTH_FILE }))
  );
  res.json({ providers: checks });
});

app.post("/api/auth/login", async (req, res) => {
  const body = req.body || {};
  const provider = String(body.provider || "").trim();
  if (!provider) return res.status(400).json({ error: "provider required" });

  if (body.apiKey) {
    // Written directly: `pi auth login --api-key` refuses to run without a terminal.
    if (["anthropic", "openai", "cursor"].includes(provider)) {
      const auth = readAuthFile(AUTH_FILE);
      auth[provider] = { type: "api_key", key: body.apiKey };
      writeAuthFile(AUTH_FILE, auth);
      return res.json({ ok: true, message: `Saved API key for ${provider}` });
    }
    await new Promise((resolve, reject) => {
      const p = spawn(PI_BIN, ["auth", "login", provider, "--api-key"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PATH: SPAWN_PATH } });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (out += d));
      p.stdin.write(`${body.apiKey}\n`);
      p.stdin.end();
      p.on("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(out || `exit ${code}`))));
    });
    return res.json({ ok: true, message: `Saved API key for ${provider}` });
  }

  if (provider === "cursor") {
    (async () => {
      try {
        const creds = await loginCursorOAuth((text) => broadcast("auth_log", { provider, text }));
        const auth = readAuthFile(AUTH_FILE);
        auth.cursor = creds;
        writeAuthFile(AUTH_FILE, auth);
        broadcast("auth_log", { provider, text: "Cursor OAuth login saved to ~/.pi/agent/auth.json.\n" });
        broadcast("auth_done", { provider, ok: true });
      } catch (err) {
        broadcast("auth_log", { provider, text: `Error: ${err instanceof Error ? err.message : String(err)}\n` });
        broadcast("auth_done", { provider, ok: false });
      }
    })();
    return res.json({ ok: true, started: true });
  }

  const p = spawn(PI_BIN, ["auth", "login", provider], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PATH: SPAWN_PATH } });
  p.stdout.setEncoding("utf8");
  p.stderr.setEncoding("utf8");
  p.stdout.on("data", (chunk) => broadcast("auth_log", { provider, text: chunk }));
  p.stderr.on("data", (chunk) => broadcast("auth_log", { provider, text: chunk }));
  p.on("exit", (code) => broadcast("auth_done", { provider, ok: code === 0 }));
  res.json({ ok: true, started: true });
});

app.post("/api/auth/logout", async (req, res) => {
  const provider = String(req.body?.provider || "").trim();
  if (!provider) return res.status(400).json({ error: "provider required" });
  if (provider === "cursor") {
    const auth = readAuthFile(AUTH_FILE);
    delete auth.cursor;
    writeAuthFile(AUTH_FILE, auth);
    return res.json({ ok: true });
  }
  await new Promise((resolve, reject) => {
    execFile(PI_BIN, ["auth", "logout", provider], { env: { ...process.env, PATH: SPAWN_PATH } }, (err, out) => (err ? reject(err) : resolve(out)));
  });
  res.json({ ok: true });
});

app.get("/api/tracker", (_req, res) => {
  const settings = loadTrackerSettings(SETTINGS_FILE);
  const trackerPath = settings.trackerPath || process.env.PI_TRACKER_FILE || "";
  res.json(readTrackerFile(trackerPath));
});

app.post("/api/tracker/settings", (req, res) => {
  const raw = req.body?.trackerPath;
  if (raw !== undefined && typeof raw !== "string") {
    return res.status(400).json({ error: "trackerPath must be a string" });
  }
  const checked = resolveSafeTrackerPath(raw || "");
  if (checked.error) {
    return res.status(400).json({ error: checked.error });
  }
  const saved = saveTrackerSettings(SETTINGS_FILE, { trackerPath: checked.configuredPath });
  res.json(readTrackerFile(saved.trackerPath));
});

app.get("/api/cloud/settings", (_req, res) => {
  const settings = loadCloudSettings(SETTINGS_FILE);
  res.json({
    settings: publicCloudSettings(settings),
    count: cloudAgents.size,
    lastSyncAt: cloudSyncState.lastSyncAt,
    errors: cloudSyncState.errors,
  });
});

app.post("/api/cloud/settings", async (req, res) => {
  try {
    const saved = saveCloudSettings(SETTINGS_FILE, req.body || {});
    await syncCloudAgents();
    res.json({
      ok: true,
      settings: publicCloudSettings(saved),
      count: cloudAgents.size,
      lastSyncAt: cloudSyncState.lastSyncAt,
      errors: cloudSyncState.errors,
      agents: [...cloudAgents.values()].map(cloudAgentSummary),
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post("/api/cloud/sync", async (_req, res) => {
  await syncCloudAgents();
  const settings = loadCloudSettings(SETTINGS_FILE);
  res.json({
    ok: true,
    settings: publicCloudSettings(settings),
    count: cloudAgents.size,
    lastSyncAt: cloudSyncState.lastSyncAt,
    errors: cloudSyncState.errors,
    agents: [...cloudAgents.values()].map(cloudAgentSummary),
  });
});

const cloudReposCache = { at: 0, repos: [] };
const cloudBranchesCache = new Map();

app.get("/api/cloud/setup", async (req, res) => {
  try {
    const settings = loadCloudSettings(SETTINGS_FILE);
    const steps = await cloudSetupSteps(String(req.query.source || ""), {
      repo: String(req.query.repo || ""),
      apiKey: String(settings.cursorApiKey || process.env.CURSOR_API_KEY || "").trim(),
      cursorApiUrl: process.env.CURSOR_CLOUD_API_URL || undefined,
      ...ghOptions(),
    });
    res.json({ steps });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// "Sign in to GitHub" in the cloud Setup list: runs gh's browser sign-in and streams its one-time code to the page.
let githubLogin = null;
app.post("/api/github/login", (_req, res) => {
  if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) {
    return res.status(400).json({
      error: "Pi Studio was started with GH_TOKEN or GITHUB_TOKEN set, so gh would keep using that. Unset it, restart Pi Studio, then sign in.",
    });
  }
  githubLogin?.kill();
  const env = { ...process.env, PATH: SPAWN_PATH };
  const p = spawn(GH_BIN, ["auth", "login", "--web", "--hostname", "github.com", "--git-protocol", "https"], { stdio: ["ignore", "pipe", "pipe"], env });
  githubLogin = p;
  let sent = false;
  const onText = (chunk) => {
    const text = String(chunk);
    const code = /code(?: \(|: )([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(text)?.[1];
    if (code && !sent) {
      sent = true;
      broadcast("github_login", { code, url: "https://github.com/login/device" });
    }
  };
  p.stdout.on("data", onText);
  p.stderr.on("data", onText);
  p.on("error", (err) => {
    if (githubLogin === p) githubLogin = null;
    broadcast("github_login_done", {
      ok: false,
      error: err.code === "ENOENT" ? "The GitHub CLI (gh) is not installed. Install it from https://cli.github.com, then restart Pi Studio." : err.message,
    });
  });
  p.on("exit", (code, signal) => {
    if (githubLogin === p) githubLogin = null;
    if (signal) return; // Replaced by a newer sign-in.
    if (code === 0) cloudReposCache.at = 0;
    broadcast("github_login_done", { ok: code === 0, error: code === 0 ? "" : "GitHub sign-in did not finish. Try again." });
  });
  res.json({ ok: true, started: true });
});

app.get("/api/cloud/repos", async (_req, res) => {
  try {
    if (Date.now() - cloudReposCache.at > 60_000 || !cloudReposCache.repos.length) {
      cloudReposCache.repos = await listGithubRepos({ ghBin: GH_BIN, env: { ...process.env, PATH: SPAWN_PATH } });
      cloudReposCache.at = Date.now();
    }
    res.json({ repos: cloudReposCache.repos });
  } catch (err) {
    res.status(400).json({ repos: [], error: err instanceof Error ? err.message : String(err) });
  }
});

app.get("/api/cloud/branches", async (req, res) => {
  const repo = String(req.query?.repo || "").trim();
  if (!repo) return res.status(400).json({ branches: [], error: "repo query parameter is required" });
  try {
    const cached = cloudBranchesCache.get(repo);
    if (cached && Date.now() - cached.at < 30_000) {
      return res.json({ repo, branches: cached.branches });
    }
    const branches = await listGithubBranches(repo, { ghBin: GH_BIN, env: { ...process.env, PATH: SPAWN_PATH } });
    cloudBranchesCache.set(repo, { at: Date.now(), branches });
    res.json({ repo, branches });
  } catch (err) {
    res.status(400).json({ repo, branches: [], error: err instanceof Error ? err.message : String(err) });
  }
});

app.post("/api/cloud/launch", async (req, res) => {
  const body = req.body || {};
  const source = String(body.source || "").trim().toLowerCase();
  try {
    if (source === "cursor") {
      const settings = loadCloudSettings(SETTINGS_FILE);
      const bridgeNote = formatCloudRelayPreamble([...agents.values(), ...cloudAgents.values()]);
      const created = await launchCursorCloudAgent(
        {
          prompt: `${String(body.prompt || "").trim()}${bridgeNote}`,
          repo: body.repo,
          ref: body.ref,
          createNewBranch: body.createNewBranch !== false,
          newBranchName: body.newBranchName,
          autoCreatePr: body.autoCreatePr,
        },
        settings
      );
      // Newly launched agents have no historical messages to skip, so enable relay immediately.
      seededCloudAgents.add(created.id);
      const localsNow = [...agents.values()];
      const launchSpot = findFreeSpriteSpot(
        [...localsNow, ...cloudAgents.values()],
        localsNow.length ? Math.max(...localsNow.map((a) => a.x || 200)) + 235 : 220,
        localsNow.length ? Math.min(...localsNow.map((a) => a.y || 200)) : 200
      );
      created.x = launchSpot.x;
      created.y = launchSpot.y;
      cloudAgents.set(created.id, created);
      const summary = cloudAgentSummary(created);
      broadcast("agent_added", summary);
      return res.status(201).json({ ok: true, source: "cursor", agent: summary });
    }
    // Tell GitHub agents who else is on the mat, so they can talk from the start.
    const githubPrompt = () =>
      quietMentions(`${String(body.prompt || "").trim()}${formatCloudRelayPreamble([...agents.values(), ...cloudAgents.values()], "", { github: true })}`);
    if (source === "copilot") {
      const result = await launchCopilotCloudAgent(
        { prompt: String(body.prompt || "").trim() && githubPrompt(), repo: body.repo, ref: body.ref },
        { ghBin: GH_BIN, env: { ...process.env, PATH: SPAWN_PATH } }
      );
      const cfg = loadCloudSettings(SETTINGS_FILE);
      if (!cfg.copilotEnabled) {
        saveCloudSettings(SETTINGS_FILE, { ...cfg, copilotEnabled: true });
      }
      syncCloudAgents().catch(() => {});
      setTimeout(() => syncCloudAgents().catch(() => {}), 15_000).unref();
      return res.status(201).json({ ok: true, source: "copilot", ...result });
    }
    if (source === "claude") {
      await checkClaudeSetup(body.repo, ghOptions());
      const result = await launchClaudeCloudAgent(
        { title: body.title || String(body.prompt || "").trim().split("\n")[0].slice(0, 80), prompt: String(body.prompt || "").trim() && githubPrompt(), repo: body.repo },
        ghOptions()
      );
      const cfg = loadCloudSettings(SETTINGS_FILE);
      if (!cfg.claudeEnabled) saveCloudSettings(SETTINGS_FILE, { ...cfg, claudeEnabled: true });
      const number = issueNumberFromUrl(result.issueUrl);
      if (!number) return res.status(201).json({ ok: true, source: "claude", ...result });
      const task = { repo: result.repo, number, title: result.title, prompt: String(body.prompt || ""), createdAt: new Date().toISOString() };
      saveClaudeTasks(CLAUDE_TASKS_FILE, [...loadClaudeTasks(CLAUDE_TASKS_FILE), task]);
      const created = normalizeClaudeTask(task);
      const localsNow = [...agents.values()];
      const spot = findFreeSpriteSpot(
        [...localsNow, ...cloudAgents.values()],
        localsNow.length ? Math.max(...localsNow.map((a) => a.x || 200)) + 235 : 220,
        localsNow.length ? Math.min(...localsNow.map((a) => a.y || 200)) : 200
      );
      created.x = spot.x;
      created.y = spot.y;
      cloudAgents.set(created.id, created);
      const summary = cloudAgentSummary(created);
      broadcast("agent_added", summary);
      // Nothing here is old history, so the first reply should be relayed.
      seededCloudAgents.add(created.id);
      // Claude usually replies within a minute, sooner than the regular sync.
      for (const ms of CLAUDE_CHECKS_MS) setTimeout(() => syncCloudAgents().catch(() => {}), ms).unref();
      return res.status(201).json({ ok: true, source: "claude", ...result, agent: summary });
    }
    return res.status(400).json({ error: 'source must be "cursor", "copilot", or "claude"' });
  } catch (err) {
    return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/* Peer-to-peer pairing & scoped collaboration */
function requirePeerAuth(req, res, next) {
  const grant = peerManager.authenticate(req.headers.authorization);
  if (!grant) return res.status(401).json({ error: "Unauthorized or revoked peer token." });
  req.peerGrant = grant;
  next();
}

app.post("/api/peer/pair/request", (req, res) => {
  try {
    const entry = peerManager.createRequest(req.body?.requesterName, {
      mutual: !!req.body?.mutual,
      requesterUrl: req.body?.requesterUrl || "",
    });
    broadcast("peer_pair_request", entry);
    // Never return the 6-digit code to the requester; only the host sees it in their UI.
    res.status(201).json({ ok: true, requestId: entry.requestId, expiresAt: entry.expiresAt, mutual: entry.mutual });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post("/api/peer/pair/verify", async (req, res) => {
  const result = peerManager.verify(req.body?.requestId, req.body?.code);
  if (!result.ok) return res.status(result.status || 400).json({ ok: false, error: result.error });
  if (result.mutual && result.requesterUrl && typeof req.body?.reverseToken === "string" && req.body.reverseToken.length >= 32) {
    try {
      peerManager.addConnection({
        name: result.requesterName,
        url: result.requesterUrl,
        scope: req.body.reverseScope === "view" ? "view" : "message",
        token: req.body.reverseToken,
      });
      syncCloudAgents().catch(() => {});
    } catch {}
  }
  broadcast("peer_pair_closed", { requestId: req.body?.requestId });
  broadcast("peer_grants_updated", publicPeerSettings(loadPeerSettings(SETTINGS_FILE)));
  res.json({ ok: true, token: result.token, hostName: result.hostName, scope: result.scope, mutual: result.mutual });
});

// Security boundary: paired teammates can ONLY see and interact with cloud agents, never local Pi agents.
app.get("/api/peer/agents", requirePeerAuth, (_req, res) => {
  const ownCloud = [...cloudAgents.values()].filter((c) => c.cloudSource !== "peer").map(cloudAgentSummary);
  res.json({ agents: ownCloud });
});

app.get("/api/peer/agents/:id", requirePeerAuth, async (req, res) => {
  const cloud = cloudAgents.get(req.params.id);
  if (cloud && cloud.cloudSource !== "peer") {
    try {
      const fresh = await fetchCloudConversation(cloud, loadCloudSettings(SETTINGS_FILE));
      return res.json({ agent: cloudAgentSummary(fresh), messages: fresh.messages });
    } catch {
      return res.json({ agent: cloudAgentSummary(cloud), messages: cloud.messages || [] });
    }
  }
  res.status(404).json({ error: "Cloud agent not found" });
});

const peerPromptTimestamps = new Map();
const PEER_RATE_LIMIT_MAX = 10;
const PEER_RATE_LIMIT_WINDOW_MS = 60_000;
const PEER_MAX_MESSAGE_CHARS = 4000;

function checkPeerRateLimit(grantId, now = Date.now()) {
  const recent = (peerPromptTimestamps.get(grantId) || []).filter((t) => now - t < PEER_RATE_LIMIT_WINDOW_MS);
  if (recent.length >= PEER_RATE_LIMIT_MAX) return false;
  recent.push(now);
  peerPromptTimestamps.set(grantId, recent);
  return true;
}

app.post("/api/peer/agents/:id/prompt", requirePeerAuth, async (req, res) => {
  if (req.peerGrant.scope !== "message") {
    return res.status(403).json({ error: "Your pairing is view-only." });
  }
  if (!checkPeerRateLimit(req.peerGrant.id)) {
    return res.status(429).json({ error: "Rate limit exceeded (max 10 peer messages per minute). Please wait a moment." });
  }
  const message = String(req.body?.message || "").trim();
  if (!message) return res.status(400).json({ error: "message required" });
  if (message.length > PEER_MAX_MESSAGE_CHARS) {
    return res.status(400).json({ error: `Message too long for peer relay (max ${PEER_MAX_MESSAGE_CHARS} characters).` });
  }
  if (message.startsWith("!")) return res.status(403).json({ error: "Direct !bash commands are disabled for paired peers." });

  const cloud = cloudAgents.get(req.params.id);
  if (cloud && cloud.cloudSource !== "peer") {
    // Persist BEFORE sending: cloud replies may arrive asynchronously or after restart.
    peerRelayPolicy.mark(cloud.id);
    const updated = await sendToCloudAgent(
      cloud,
      `[Message from teammate "${req.peerGrant.name}"]:\n${message}`,
      loadCloudSettings(SETTINGS_FILE)
    );
    broadcast("peer_activity", { from: req.peerGrant.name, agentName: cloud.name, agentId: cloud.id });
    return res.json({ ok: true, agent: cloudAgentSummary(updated), messages: updated.messages });
  }
  res.status(404).json({ error: "Cloud agent not found" });
});

/* Local UI endpoints for managing peer pairing */
app.get("/api/peers", (_req, res) => {
  res.json({
    ...publicPeerSettings(loadPeerSettings(SETTINGS_FILE)),
    pending: peerManager.listPending(),
  });
});

app.post("/api/peers/name", (req, res) => {
  try {
    const peers = peerManager.setDisplayName(req.body?.displayName);
    res.json({ ok: true, ...publicPeerSettings(peers) });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post("/api/peers/pair/respond", (req, res) => {
  try {
    const result = peerManager.respond(req.body?.requestId, {
      approve: !!req.body?.approve,
      scope: req.body?.scope,
      confirmedRequesterUrl: req.body?.confirmedRequesterUrl,
    });
    if (!result.approved) broadcast("peer_pair_closed", { requestId: result.requestId });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post("/api/peers/connect/start", async (req, res) => {
  try {
    const url = validatePeerUrl(req.body?.url);
    const mutual = !!req.body?.mutual;
    const requesterUrl = mutual ? validatePeerUrl(req.body?.myUrl || `http://${HOST}:${PORT}`) : "";
    const requesterName = String(req.body?.requesterName || loadPeerSettings(SETTINGS_FILE).displayName).trim();
    const r = await fetch(`${url}/api/peer/pair/request`, {
      redirect: "error",
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ requesterName, mutual, requesterUrl }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ error: data.error || `Peer returned ${r.status}` });
    res.status(201).json({ ok: true, url, requestId: data.requestId, expiresAt: data.expiresAt, mutual: !!data.mutual });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post("/api/peers/connect/verify", async (req, res) => {
  try {
    const url = validatePeerUrl(req.body?.url);
    const mutual = !!req.body?.mutual;
    const reverseScope = req.body?.reverseScope === "view" ? "view" : "message";
    let reverseGrant = null;
    const body = { requestId: req.body?.requestId, code: req.body?.code };
    if (mutual) {
      reverseGrant = peerManager.createGrantForPeer("Teammate", reverseScope);
      body.reverseToken = reverseGrant.token;
      body.reverseScope = reverseScope;
    }
    const r = await fetch(`${url}/api/peer/pair/verify`, {
      redirect: "error",
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.token) {
      if (reverseGrant) peerManager.revokeGrant(reverseGrant.grant.id);
      return res.status(r.status || 400).json({ error: data.error || "Verification failed." });
    }
    if (reverseGrant && data.hostName) {
      peerManager.renameGrant(reverseGrant.grant.id, data.hostName);
    }
    const conn = peerManager.addConnection({
      name: data.hostName || "Teammate",
      url,
      scope: data.scope,
      token: data.token,
    });
    await syncCloudAgents();
    res.json({
      ok: true,
      mutual: !!data.mutual,
      connection: { id: conn.id, name: conn.name, url: conn.url, scope: conn.scope, enabled: conn.enabled },
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.delete("/api/peers/connections/:id", async (req, res) => {
  peerManager.removeConnection(req.params.id);
  await syncCloudAgents();
  res.json({ ok: true });
});

app.delete("/api/peers/grants/:id", (req, res) => {
  peerManager.revokeGrant(req.params.id);
  res.json({ ok: true });
});

app.use((err, _req, res, _next) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
});

const hasEnabledCloud = (cfg) =>
  cfg.copilotEnabled ||
  cfg.claudeEnabled ||
  cfg.cursorEnabled ||
  (cfg.customConnectors || []).some((c) => c.enabled) ||
  peerConnections().some((c) => c.enabled);

const server = app.listen(PORT, HOST, () => {
  console.log(`Pi Studio running at http://${HOST}:${PORT}`);
  console.log(`Default agent cwd: ${DEFAULT_CWD}`);
  if (PEERS_ENABLED) console.log("\nWarning: teammate pairing is on. It is experimental and not safe on an untrusted network. Never point a proxy or tunnel at all of Pi Studio; see \"Security\" in the README.");
  execFile(PI_BIN, ["--version"], { env: { ...process.env, PATH: SPAWN_PATH } }, (err) => {
    if (err?.code === "ENOENT") console.log(`\nPi is not installed or not on PATH, so agents can't start. Install it, then restart Pi Studio:\n  ${PI_INSTALL_COMMAND}`);
  });
  const notice = cursorNotice();
  if (notice) console.log(`\n${notice.message}\n  ${notice.command}`);
  const cloudCfg = loadCloudSettings(SETTINGS_FILE);
  if (hasEnabledCloud(cloudCfg)) {
    syncCloudAgents().catch(() => {});
  }
});

const cloudPollTimer = setInterval(() => {
  const cloudCfg = loadCloudSettings(SETTINGS_FILE);
  if (hasEnabledCloud(cloudCfg)) {
    syncCloudAgents().catch(() => {});
  }
}, 10_000);
cloudPollTimer.unref();

server.on("error", (err) => {
  if (err && err.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use. Run with another port: PORT=${PORT + 1} node server.mjs`);
    process.exit(1);
  }
  throw err;
});

function shutdown() {
  for (const res of sseClients) {
    try {
      res.end();
    } catch {}
  }
  sseClients.clear();
  for (const a of agents.values()) a.dispose();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
