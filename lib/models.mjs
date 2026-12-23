/** The models in a `get_available_models` response, reduced to what the UI needs. */
export function toModels(res) {
  const raw = Array.isArray(res) ? res : res?.models || [];
  return raw.map((m) => ({ provider: m.provider, id: m.id, name: m.name || m.id, reasoning: !!m.reasoning }));
}

/** Every model a newly started Pi can use, including those Cursor lists only when asked. */
export async function listModels(sendCommand) {
  const { commands = [] } = (await sendCommand({ type: "get_commands" })) || {};
  // Without the extension, Pi would send the sync command to a model as a chat message.
  if (commands.some((c) => c.name === "cursor-sync-models")) {
    await sendCommand({ type: "prompt", message: "/cursor-sync-models" }).catch(() => {});
  }
  return toModels(await sendCommand({ type: "get_available_models" }));
}

/** Resolve dynamic Cursor models before selecting them; never invent a custom ID. */
export async function selectAgentModel(sendCommand, provider, modelId) {
  if (provider === "cursor") {
    const result = await sendCommand({ type: "prompt", message: "/cursor-sync-models" });
    if (result?.disposition !== "handled") {
      throw new Error("Cursor integration unavailable. Check that the Cursor extension loads in Pi, then use Restart Pi.");
    }
    const models = toModels(await sendCommand({ type: "get_available_models" }));
    if (!models.some((m) => m.provider === provider && m.id === modelId)) {
      throw new Error(`Cursor model "${modelId}" is unavailable after model sync. Check Cursor sign-in and select an available model.`);
    }
  }
  return sendCommand({ type: "set_model", provider, modelId });
}
