import fs from "node:fs";

export const DEFAULT_ROSTER = [
  { id: "agent-1", name: "Nova", role: "General Purpose", avatar: "wizard", color: "#818cf8", x: 190, y: 190 },
  { id: "agent-2", name: "Pixel", role: "General Purpose", avatar: "robot", color: "#34d399", x: 470, y: 190 },
  { id: "agent-3", name: "Beacon", role: "General Purpose", avatar: "astronaut", color: "#f59e0b", x: 330, y: 350 },
];

export function normalizeAgentId(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || `agent-${Date.now().toString(36)}`;
}

export function serializeAgentConfig(a) {
  return {
    id: a.id,
    name: a.name,
    role: a.role,
    avatar: a.avatar,
    customAvatar: a.customAvatar || "",
    color: a.color,
    x: Math.round(a.x),
    y: Math.round(a.y),
    cwd: a.cwd,
    tools: a.tools,
    noSkills: !!a.noSkills,
    noMcp: !!a.noMcp,
    systemPrompt: a.systemPrompt || "",
    provider: a.provider || "",
    modelId: a.modelId || "",
    thinkingLevel: a.thinkingLevel || "medium",
  };
}

export function saveRosterFile(filePath, agentsIterable) {
  const list = [...agentsIterable].map(serializeAgentConfig);
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(list, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

export function loadRosterFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return { existed: false, entries: DEFAULT_ROSTER.map((x) => ({ ...x })) };
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!Array.isArray(parsed)) {
    throw new Error(`Expected array in ${filePath}`);
  }
  return { existed: true, entries: parsed };
}

/**
 * Computes patched config fields and whether changing them requires restarting
 * the agent's Pi subprocess (visual-only fields like avatar/color do not).
 */
export function computeAgentPatch(current, patch, defaultCwd) {
  const next = {
    name: patch.name !== undefined ? String(patch.name).trim() || current.name : current.name,
    role: patch.role !== undefined ? String(patch.role).trim() || "General Purpose" : current.role,
    cwd: patch.cwd !== undefined ? String(patch.cwd).trim() || defaultCwd : current.cwd,
    tools: patch.tools !== undefined ? String(patch.tools).trim() : current.tools,
    noSkills: patch.noSkills !== undefined ? !!patch.noSkills : !!current.noSkills,
    noMcp: patch.noMcp !== undefined ? !!patch.noMcp : !!current.noMcp,
    systemPrompt: patch.systemPrompt !== undefined ? String(patch.systemPrompt) : current.systemPrompt || "",
    avatar: patch.avatar ? String(patch.avatar) : current.avatar,
    customAvatar: patch.customAvatar !== undefined ? String(patch.customAvatar) : current.customAvatar || "",
    color: patch.color ? String(patch.color) : current.color,
  };

  const needsRestart =
    next.name !== current.name ||
    next.role !== current.role ||
    next.cwd !== current.cwd ||
    next.tools !== current.tools ||
    next.noSkills !== !!current.noSkills ||
    next.noMcp !== !!current.noMcp ||
    next.systemPrompt !== (current.systemPrompt || "");

  return { next, needsRestart };
}
