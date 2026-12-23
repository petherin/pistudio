import test from "node:test";
import assert from "node:assert/strict";
import { listModels, selectAgentModel } from "../lib/models.mjs";

test("listing models syncs Cursor first, but only when Pi has the sync command", async () => {
  const pi = (commands) => {
    const sent = [];
    const send = async (cmd) => {
      sent.push(cmd.message || cmd.type);
      if (cmd.type === "get_commands") return { commands };
      if (cmd.type === "prompt") throw new Error("Cursor is offline");
      return { models: [{ provider: "acme", id: "one" }] };
    };
    return { sent, send };
  };
  const plain = pi([]), cursor = pi([{ name: "cursor-sync-models" }]);
  assert.deepEqual(await listModels(plain.send), [{ provider: "acme", id: "one", name: "one", reasoning: false }]);
  assert.deepEqual(plain.sent, ["get_commands", "get_available_models"]);
  assert.equal((await listModels(cursor.send)).length, 1, "a failed sync still lists the rest");
  assert.deepEqual(cursor.sent, ["get_commands", "/cursor-sync-models", "get_available_models"]);
});

test("Cursor selection waits for catalogue sync before resolving a live-only Opus model", async () => {
  const calls = [];
  const model = { provider: "cursor", id: "claude-opus-5-6-xhigh", api: "cursor-chat-api" };
  const result = await selectAgentModel(async (cmd) => {
    calls.push(cmd);
    if (cmd.type === "prompt") return { disposition: "handled" };
    if (cmd.type === "get_available_models") return { models: [model] };
    return model;
  }, model.provider, model.id);
  assert.equal(result, model);
  assert.deepEqual(calls.map((c) => c.type), ["prompt", "get_available_models", "set_model"]);
  assert.equal(calls[0].message, "/cursor-sync-models");
});

test("missing Cursor models are rejected without attempting custom model selection", async () => {
  const calls = [];
  await assert.rejects(selectAgentModel(async (cmd) => {
    calls.push(cmd.type);
    return cmd.type === "prompt" ? { disposition: "handled" } : { models: [] };
  }, "cursor", "unavailable-opus"), /unavailable after model sync/);
  assert.deepEqual(calls, ["prompt", "get_available_models"]);
});

test("missing Cursor extension is reported instead of proceeding with selection", async () => {
  await assert.rejects(selectAgentModel(async () => ({ disposition: "started" }), "cursor", "opus"), /integration unavailable/);
});

test("non-Cursor providers keep their existing selection path", async () => {
  const calls = [];
  await selectAgentModel(async (cmd) => { calls.push(cmd); }, "anthropic", "opus");
  assert.deepEqual(calls, [{ type: "set_model", provider: "anthropic", modelId: "opus" }]);
});
