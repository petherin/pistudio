import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/**
 * Pi extension loaded by Pi Studio agents.
 * Exposes `list_agents` and `message_agent` so agents can collaborate
 * and the UI can animate inter-agent conversations in real time.
 */
export default function (pi: ExtensionAPI) {
  const meshUrl = process.env.PI_MESH_URL;
  const selfId = process.env.PI_AGENT_ID || "unknown";

  if (!meshUrl) {
    return;
  }

  pi.registerTool({
    name: "list_agents",
    label: "List Agents",
    description:
      "List all other agents currently active in the Sprite UI workspace, with their IDs, roles, providers, and models.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, signal) {
      const res = await fetch(`${meshUrl}/api/mesh/agents`, { signal });
      if (!res.ok) {
        throw new Error(`Failed to list agents: ${res.status}`);
      }
      const data = await res.json();
      return {
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        details: data,
      };
    },
  });

  pi.registerTool({
    name: "message_agent",
    label: "Message Agent",
    description:
      "Send a message to another active agent by its agent ID and wait for its reply. Use list_agents first if you are unsure of the target ID.",
    parameters: Type.Object({
      to: Type.String({ description: "Target agent ID (e.g. 'reviewer', 'sre', 'coder')" }),
      message: Type.String({ description: "The question or task to send to the target agent" }),
    }),
    async execute(_toolCallId, params, signal) {
      const res = await fetch(`${meshUrl}/api/mesh/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          from: selfId,
          to: params.to,
          message: params.message,
        }),
        signal,
      });
      const data = (await res.json()) as { ok?: boolean; reply?: string; error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `Mesh send failed (${res.status})`);
      }
      return {
        content: [{ type: "text", text: data.reply || "(empty reply)" }],
        details: { from: selfId, to: params.to },
      };
    },
  });
}
