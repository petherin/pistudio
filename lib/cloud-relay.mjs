const ASK_RE = /(?:^|\n)\s*@ask\[([^\]]+)\]\s*:\s*([^\n]+)/gi;
const MENTION_RE = /(?:^|\n)\s*@([A-Za-z0-9_-]+)\s*:\s*([^\n]+)/g;
const HOP_RE = /\[Relay hop (\d+)\/(\d+)\]/i;
export const MAX_CLOUD_RELAY_HOPS = 4;

/**
 * Resolve a target ID or display name against a Map (or iterable) of agents,
 * optionally excluding `excludeId` so an agent never relays to itself.
 */
export function resolveAgentTarget(agentsMap, target, excludeId = "") {
  const key = String(target || "").trim();
  if (!key) return null;
  const entries = agentsMap instanceof Map ? [...agentsMap.values()] : [...(agentsMap || [])];
  const lower = key.toLowerCase();
  for (const agent of entries) {
    if (!agent?.id || agent.id === excludeId) continue;
    if (agent.id === key || agent.id.toLowerCase() === lower || String(agent.name || "").toLowerCase() === lower) {
      return agent;
    }
  }
  return null;
}

export const resolveLocalAgent = resolveAgentTarget;

/**
 * Extract `@ask[target]: message` or `@<agent>: message` directives from a
 * cloud agent's assistant reply. Plain `@name:` only matches known agents
 * when `knownAgents` is provided so unrelated `@handles` are never relayed.
 */
export function parseCloudAskDirectives(text, knownAgents = null, excludeId = "") {
  const raw = String(text || "");
  if (!raw.includes("@")) return [];
  const results = [];
  const seen = new Set();

  for (const match of raw.matchAll(ASK_RE)) {
    const target = match[1].trim();
    const message = match[2].trim();
    const key = `${target.toLowerCase()}:${message}`;
    if (target && message && !seen.has(key)) {
      seen.add(key);
      results.push({ target, message });
    }
  }

  if (knownAgents) {
    for (const match of raw.matchAll(MENTION_RE)) {
      const target = match[1].trim();
      const message = match[2].trim();
      if (!target || target.toLowerCase() === "ask" || !message) continue;
      if (!resolveAgentTarget(knownAgents, target, excludeId)) continue;
      const key = `${target.toLowerCase()}:${message}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({ target, message });
      }
    }
  }

  return results;
}

export function extractRelayHop(text) {
  const m = String(text || "").match(HOP_RE);
  return m ? Number(m[1]) : 0;
}

/**
 * True if a user's follow-up to a cloud agent mentions any other agent by ID or name.
 */
export function mentionsAnyAgent(text, allAgents, excludeId = "") {
  const lower = String(text || "").toLowerCase();
  if (!lower) return false;
  for (const a of allAgents) {
    if (!a?.id || a.id === excludeId) continue;
    const id = a.id.toLowerCase();
    const name = String(a.name || "").toLowerCase();
    const tokens = [id, name].filter(Boolean).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    if (tokens.length && new RegExp(`(^|[^a-z0-9_-])@?(${tokens.join("|")})([^a-z0-9_-]|$)`, "i").test(lower)) {
      return true;
    }
  }
  return false;
}

export const mentionsLocalAgent = mentionsAnyAgent;

/**
 * Short bridge instruction appended when launching or messaging a cloud agent so
 * it knows how to reach other Pi Studio agents (local or cloud) via Studio's relay.
 */
export function formatCloudRelayPreamble(allAgents, excludeId = "") {
  const list = [...allAgents]
    .filter((a) => a && a.id && a.id !== excludeId)
    .map((a) => `${a.id} (${a.name}${a.kind === "cloud" ? ` · ${a.cloudMeta?.sourceLabel || "Cloud"}` : ""})`)
    .join(", ");
  if (!list) return "";
  return (
    `\n\n[Pi Studio Bridge] Available agents via Pi Studio relay: ${list}. ` +
    `To send a message to one, include a line starting with \`@<agent-id>: <message>\` (or \`@ask[<agent-id>]: <message>\`) in your reply and Pi Studio will forward it.`
  );
}
