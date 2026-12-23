import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const OWNER_RE = /^[A-Za-z0-9_.-]+$/;
const CURSOR_ID_RE = /^[A-Za-z0-9_-]+$/;
const REF_RE = /^[A-Za-z0-9_./-]+$/;
const CONNECTOR_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const DEFAULT_CURSOR_API_URL = "https://api.cursor.com";
const ACTIVE_STATES = new Set(["CREATING", "RUNNING", "PENDING", "THINKING", "WORKING", "IN_PROGRESS"]);
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_CLOUD_SETTINGS = {
  onlyMine: true,
  activeOnly: true,
  copilotEnabled: false,
  copilotOnlyMine: true,
  copilotOwner: "",
  copilotRepo: "",
  claudeEnabled: false,
  claudeOwner: "",
  claudeRepo: "",
  cursorEnabled: false,
  cursorActiveOnly: true,
  cursorApiKey: "",
  customConnectors: [],
};

function readRawSettings(settingsFile) {
  try {
    if (!fs.existsSync(settingsFile)) return {};
    const parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function validateConnectorUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || "").trim());
  } catch {
    throw new Error("Custom platform URL must be a valid URL.");
  }
  const isLocal = u.hostname === "127.0.0.1" || u.hostname === "localhost";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLocal)) {
    throw new Error("Custom platform URL must use https:// (or http://localhost / 127.0.0.1 for local adapters).");
  }
  return u.toString().replace(/\/+$/, "");
}

function sanitizeConnectorId(name, fallback = "custom") {
  const slug = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30);
  return slug || fallback;
}

export function loadCloudSettings(settingsFile) {
  const raw = readRawSettings(settingsFile).cloud || {};
  const onlyMine = raw.onlyMine !== undefined ? raw.onlyMine !== false : raw.copilotOnlyMine !== false;
  const activeOnly = raw.activeOnly !== undefined ? raw.activeOnly !== false : raw.cursorActiveOnly !== false;
  const customConnectors = Array.isArray(raw.customConnectors)
    ? raw.customConnectors
        .filter((c) => c && typeof c.name === "string" && typeof c.baseUrl === "string")
        .map((c, idx) => ({
          id: CONNECTOR_ID_RE.test(c.id || "") ? c.id : sanitizeConnectorId(c.name, `custom-${idx + 1}`),
          name: c.name.trim(),
          baseUrl: c.baseUrl.trim().replace(/\/+$/, ""),
          enabled: c.enabled !== false,
          authToken: typeof c.authToken === "string" ? c.authToken.trim() : "",
        }))
    : [];

  return {
    onlyMine,
    activeOnly,
    copilotEnabled: !!raw.copilotEnabled,
    copilotOnlyMine: onlyMine,
    copilotOwner: typeof raw.copilotOwner === "string" ? raw.copilotOwner.trim() : "",
    copilotRepo: typeof raw.copilotRepo === "string" ? raw.copilotRepo.trim() : "",
    claudeEnabled: !!raw.claudeEnabled,
    claudeOwner: typeof raw.claudeOwner === "string" ? raw.claudeOwner.trim() : "",
    claudeRepo: typeof raw.claudeRepo === "string" ? raw.claudeRepo.trim() : "",
    cursorEnabled: !!raw.cursorEnabled,
    cursorActiveOnly: activeOnly,
    cursorApiKey: typeof raw.cursorApiKey === "string" ? raw.cursorApiKey.trim() : "",
    customConnectors,
  };
}

export function validateCloudSettings(input = {}) {
  const copilotOwner = typeof input.copilotOwner === "string" ? input.copilotOwner.trim() : "";
  const copilotRepo = typeof input.copilotRepo === "string" ? input.copilotRepo.trim() : "";
  const claudeOwner = typeof input.claudeOwner === "string" ? input.claudeOwner.trim() : "";
  const claudeRepo = typeof input.claudeRepo === "string" ? input.claudeRepo.trim() : "";
  for (const [label, val] of [["GitHub Copilot owner/org", copilotOwner], ["Claude Code owner/org", claudeOwner]]) {
    if (val && !OWNER_RE.test(val)) {
      throw new Error(`${label} must contain only letters, numbers, dots, underscores, or hyphens.`);
    }
  }
  for (const [label, val] of [["GitHub Copilot repo", copilotRepo], ["Claude Code repo", claudeRepo]]) {
    if (val && !REPO_RE.test(val)) {
      throw new Error(`${label} must be in owner/repo format.`);
    }
  }
  const onlyMine = input.onlyMine !== undefined ? input.onlyMine !== false : input.copilotOnlyMine !== false;
  const activeOnly = input.activeOnly !== undefined ? input.activeOnly !== false : input.cursorActiveOnly !== false;

  let customConnectors;
  if (Array.isArray(input.customConnectors)) {
    customConnectors = input.customConnectors.map((c, idx) => {
      const name = String(c?.name || "").trim();
      if (!name) throw new Error("Custom platform name is required.");
      const baseUrl = validateConnectorUrl(c?.baseUrl);
      const id = CONNECTOR_ID_RE.test(c?.id || "") ? c.id : sanitizeConnectorId(name, `custom-${idx + 1}`);
      return {
        id,
        name,
        baseUrl,
        enabled: c?.enabled !== false,
        authToken: typeof c?.authToken === "string" ? c.authToken.trim() : undefined,
      };
    });
  }

  return {
    onlyMine,
    activeOnly,
    copilotEnabled: !!input.copilotEnabled,
    copilotOnlyMine: onlyMine,
    copilotOwner,
    copilotRepo,
    claudeEnabled: !!input.claudeEnabled,
    claudeOwner,
    claudeRepo,
    cursorEnabled: !!input.cursorEnabled,
    cursorActiveOnly: activeOnly,
    cursorApiKey: typeof input.cursorApiKey === "string" ? input.cursorApiKey.trim() : undefined,
    clearCursorApiKey: !!input.clearCursorApiKey,
    customConnectors,
  };
}

export function saveCloudSettings(settingsFile, patch) {
  const valid = validateCloudSettings(patch);
  const existing = readRawSettings(settingsFile);
  const prevCloud = loadCloudSettings(settingsFile);
  const prevById = new Map(prevCloud.customConnectors.map((c) => [c.id, c]));

  const nextCustom =
    valid.customConnectors !== undefined
      ? valid.customConnectors.map((c) => ({
          id: c.id,
          name: c.name,
          baseUrl: c.baseUrl,
          enabled: c.enabled,
          authToken: c.authToken !== undefined && c.authToken !== "" ? c.authToken : prevById.get(c.id)?.authToken || "",
        }))
      : prevCloud.customConnectors;

  const nextCloud = {
    onlyMine: valid.onlyMine,
    activeOnly: valid.activeOnly,
    copilotEnabled: valid.copilotEnabled,
    copilotOnlyMine: valid.onlyMine,
    copilotOwner: valid.copilotOwner,
    copilotRepo: valid.copilotRepo,
    claudeEnabled: valid.claudeEnabled,
    claudeOwner: valid.claudeOwner,
    claudeRepo: valid.claudeRepo,
    cursorEnabled: valid.cursorEnabled,
    cursorActiveOnly: valid.activeOnly,
    cursorApiKey: valid.clearCursorApiKey
      ? ""
      : valid.cursorApiKey !== undefined && valid.cursorApiKey !== ""
        ? valid.cursorApiKey
        : prevCloud.cursorApiKey,
    customConnectors: nextCustom,
  };
  const dir = path.dirname(settingsFile);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${settingsFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...existing, cloud: nextCloud }, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmp, settingsFile);
  return nextCloud;
}

export function publicCloudSettings(settings, env = process.env) {
  const hasStoredKey = !!settings.cursorApiKey;
  const hasEnvKey = !!String(env.CURSOR_API_KEY || "").trim();
  const onlyMine = settings.onlyMine !== undefined ? settings.onlyMine !== false : settings.copilotOnlyMine !== false;
  const activeOnly = settings.activeOnly !== undefined ? settings.activeOnly !== false : settings.cursorActiveOnly !== false;
  return {
    onlyMine,
    activeOnly,
    copilotEnabled: !!settings.copilotEnabled,
    copilotOnlyMine: onlyMine,
    copilotOwner: settings.copilotOwner || "",
    copilotRepo: settings.copilotRepo || "",
    claudeEnabled: !!settings.claudeEnabled,
    claudeOwner: settings.claudeOwner || "",
    claudeRepo: settings.claudeRepo || "",
    cursorEnabled: !!settings.cursorEnabled,
    cursorActiveOnly: activeOnly,
    hasCursorApiKey: hasStoredKey || hasEnvKey,
    cursorKeySource: hasStoredKey ? "local" : hasEnvKey ? "env" : "none",
    customConnectors: (settings.customConnectors || []).map((c) => ({
      id: c.id,
      name: c.name,
      baseUrl: c.baseUrl,
      enabled: c.enabled !== false,
      hasAuthToken: !!c.authToken,
    })),
  };
}

const TOKEN_URL = "https://github.com/settings/personal-access-tokens";

/** Turns common `gh` sign-in and permission errors into steps the user can follow. */
export function describeGhError(detail, env = process.env) {
  if (/gh auth login|GH_TOKEN environment variable/i.test(detail)) {
    return [
      "GitHub is not connected. On the machine running Pi Studio:",
      "1. Install the GitHub CLI from https://cli.github.com",
      "2. Run: gh auth login",
      "3. Try again.",
    ].join("\n");
  }
  const fix = env.GH_TOKEN ? "update or unset GH_TOKEN, then restart Pi Studio" : "run: gh auth login";
  if (/bad credentials/i.test(detail)) {
    return `GitHub rejected your sign-in. The token may be mistyped, expired or revoked. To fix it, ${fix}.\n\n${detail}`;
  }
  if (/resource not accessible by (personal access token|integration)/i.test(detail)) {
    return `Your GitHub token is not allowed to do this. At ${TOKEN_URL}, check that it covers this repository, with Issues and Pull requests set to read and write and Contents set to read-only.\n\n${detail}`;
  }
  return detail;
}

export function defaultExecGh(args, { ghBin = "gh", env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(ghBin, args, { env, maxBuffer: 8 * 1024 * 1024, timeout: 20_000 }, (err, stdout, stderr) => {
      if (err) {
        const detail = (stderr || stdout || err.message || "").trim();
        const error = new Error(err.code === "ENOENT" ? "The GitHub CLI (gh) is not installed. Install it from https://cli.github.com" : describeGhError(detail, env) || `gh ${args[0]} failed`);
        error.code = err.code;
        reject(error);
        return;
      }
      resolve(stdout);
    });
  });
}

function sanitizeSpriteId(prefix, raw) {
  const slug = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return `cloud-${prefix}-${slug || "agent"}`;
}

export function isActiveOrRecentAgent(status, updatedAt, createdAt, nowMs = Date.now()) {
  const st = String(status || "").toUpperCase();
  if (ACTIVE_STATES.has(st)) return true;
  const stamp = updatedAt || createdAt;
  if (!stamp) return false;
  const ms = Date.parse(stamp);
  return Number.isFinite(ms) && nowMs - ms <= RECENT_WINDOW_MS;
}

export function isActiveOrRecentCursorAgent(item, nowMs = Date.now()) {
  return isActiveOrRecentAgent(item?.status, item?.updatedAt, item?.createdAt, nowMs);
}

function prStatusFromRollup(pr, taskState = "") {
  const st = String(taskState || "").toUpperCase();
  const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [];
  const failing = checks.some((c) => {
    const conc = String(c?.conclusion || c?.state || "").toUpperCase();
    return ["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "CANCELLED"].includes(conc);
  });
  const pending = checks.some((c) => {
    const cst = String(c?.status || c?.state || "").toUpperCase();
    return ["IN_PROGRESS", "QUEUED", "PENDING", "EXPECTED"].includes(cst);
  });
  if (st === "FAILED" || st === "ERROR" || failing) {
    return { status: "error", activity: failing ? "Checks failing" : "Task failed", stateLabel: pr.isDraft ? "Draft PR · Failing" : "Open PR · Failing" };
  }
  if (ACTIVE_STATES.has(st)) {
    return { status: "thinking", activity: "Working on PR…", stateLabel: "Draft PR · Working" };
  }
  if (pending) {
    return { status: "thinking", activity: "Running checks…", stateLabel: "Checks running" };
  }
  return { status: "idle", activity: "Ready for review", stateLabel: pr.isDraft ? "Draft PR" : "Open PR" };
}

// The only accounts whose comments count as the agent speaking. "[bot]" cannot appear in a person's username, and
// names are matched whole, because anyone can register a name that merely contains "bot" or "claude".
const AGENT_LOGINS = { claude: ["claude[bot]"], copilot: ["Copilot", "copilot-swe-agent[bot]"] };
export const isAgentComment = (comment, source) =>
  comment?.user?.type === "Bot" && !!AGENT_LOGINS[source]?.includes(comment.user.login);

function normalizeGithubPrAgent(pr, { source, sourceLabel, avatar, color }, index = 0) {
  const repo = pr.repository?.nameWithOwner || pr.repo || "";
  const prNumber = Number(pr.number);
  const title = String(pr.title || `PR #${prNumber}`).trim();
  const shortRepo = repo.includes("/") ? repo.split("/")[1] : repo;
  const taskState = pr.taskState || "";
  const { status, activity, stateLabel } = prStatusFromRollup(pr, taskState);
  const updatedMs = pr.updatedAt ? Date.parse(pr.updatedAt) : Date.now();
  const messages = [];
  // A description can be edited by whoever opened the pull request, so it is never treated as the agent speaking.
  if (pr.body) {
    messages.push({
      id: `cloud-pr-body-${prNumber}`,
      role: "user",
      from: pr.author?.login || "Description",
      text: pr.body,
      ts: pr.createdAt ? Date.parse(pr.createdAt) : updatedMs,
    });
  }
  const comments = Array.isArray(pr.comments) ? pr.comments : [];
  comments.forEach((c, idx) => {
    const login = c.user?.login || "commenter";
    const isBot = isAgentComment(c, source);
    const ts = c.created_at ? Date.parse(c.created_at) : updatedMs;
    const text = tidyGithubComment(c.body, isBot);
    if (isBot) {
      messages.push({
        id: `cloud-c-${c.id ?? idx}`,
        role: "assistant",
        text,
        ts,
        streaming: false,
        toolCalls: [],
        parts: [{ key: "t0", type: "text", text }],
      });
    } else {
      messages.push({
        id: `cloud-c-${c.id ?? idx}`,
        role: "user",
        from: login,
        text,
        ts,
      });
    }
  });
  const displayRepo = shortRepo.length > 14 ? `${shortRepo.slice(0, 13)}…` : shortRepo;
  return {
    id: sanitizeSpriteId(source, `${repo}-${prNumber}`),
    kind: "cloud",
    cloudSource: source,
    name: displayRepo ? `#${prNumber} · ${displayRepo}` : `${sourceLabel} #${prNumber}`,
    role: shortRepo ? `${shortRepo} · ${stateLabel}` : stateLabel,
    avatar,
    customAvatar: "",
    color,
    x: 140 + (index % 4) * 235,
    y: 540 + Math.floor(index / 4) * 235,
    cwd: repo,
    provider: `${source}-cloud`,
    modelId: "cloud-agent",
    thinkingLevel: "off",
    steeringMode: "one-at-a-time",
    followUpMode: "one-at-a-time",
    status,
    running: true,
    activity,
    lastError: status === "error" ? "One or more PR checks failed" : null,
    sessionFile: null,
    stats: null,
    messageCount: messages.length,
    messages,
    cloudMeta: {
      source,
      sourceLabel,
      externalId: `${repo}#${prNumber}`,
      repo,
      prNumber,
      title,
      branch: pr.headRefName || "",
      url: pr.url || "",
      stateLabel,
      taskState,
      updatedAt: pr.updatedAt || null,
    },
  };
}

export function normalizeCopilotPr(pr, index = 0) {
  return normalizeGithubPrAgent(
    pr,
    { source: "copilot", sourceLabel: "GitHub Copilot", avatar: "astronaut", color: "#a78bfa" },
    index
  );
}

export function normalizeClaudePr(pr, index = 0) {
  return normalizeGithubPrAgent(
    pr,
    { source: "claude", sourceLabel: "Claude Code", avatar: "owl", color: "#f59e0b" },
    index
  );
}

export async function listCopilotCloudAgents(settings, { execGh = defaultExecGh, ghBin = "gh", env = process.env, nowMs = Date.now() } = {}) {
  const onlyMine = settings.onlyMine !== undefined ? settings.onlyMine !== false : settings.copilotOnlyMine !== false;
  if (onlyMine) {
    try {
      const stdout = await execGh(
        [
          "agent-task",
          "list",
          "--limit",
          "20",
          "--json",
          "id,name,pullRequestNumber,pullRequestState,pullRequestTitle,pullRequestUrl,repository,state,updatedAt,createdAt",
        ],
        { ghBin, env }
      );
      const tasks = JSON.parse(stdout || "[]");
      if (Array.isArray(tasks)) {
        const filtered = tasks.filter((t) => {
          if (!t?.pullRequestNumber) return false;
          if (t.pullRequestState && String(t.pullRequestState).toUpperCase() !== "OPEN") return false;
          const repo = String(t.repository || "");
          if (settings.copilotRepo && repo.toLowerCase() !== settings.copilotRepo.toLowerCase()) return false;
          if (!settings.copilotRepo && settings.copilotOwner && !repo.toLowerCase().startsWith(`${settings.copilotOwner.toLowerCase()}/`)) return false;
          if (settings.activeOnly !== false && !isActiveOrRecentAgent(t.state, t.updatedAt, t.createdAt, nowMs)) return false;
          return true;
        });
        return filtered.map((t, idx) =>
          normalizeCopilotPr(
            {
              number: t.pullRequestNumber,
              title: t.pullRequestTitle || t.name || `PR #${t.pullRequestNumber}`,
              url: t.pullRequestUrl || "",
              repo: t.repository || "",
              isDraft: true,
              taskState: t.state || "",
              updatedAt: t.updatedAt,
              createdAt: t.createdAt,
            },
            idx
          )
        );
      }
    } catch {
      // Fall back to `gh search prs` on older `gh` versions without `agent-task`.
    }
  }

  const args = [
    "search",
    "prs",
    "--state=open",
    "--author=app/copilot-swe-agent",
    "--limit=15",
    "--json",
    "number,title,url,repository,isDraft,updatedAt,createdAt,body",
  ];
  if (onlyMine) args.push("--involves=@me");
  if (settings.copilotRepo && REPO_RE.test(settings.copilotRepo)) {
    args.push(`--repo=${settings.copilotRepo}`);
  } else if (settings.copilotOwner && OWNER_RE.test(settings.copilotOwner)) {
    args.push(`--owner=${settings.copilotOwner}`);
  }
  const stdout = await execGh(args, { ghBin, env });
  const list = JSON.parse(stdout || "[]");
  if (!Array.isArray(list)) return [];
  const filtered = settings.activeOnly === false
    ? list
    : list.filter((pr) => isActiveOrRecentAgent("OPEN", pr.updatedAt, pr.createdAt, nowMs));
  return filtered.map((pr, idx) => normalizeCopilotPr(pr, idx));
}

export async function listClaudeCloudAgents(settings, { execGh = defaultExecGh, ghBin = "gh", env = process.env, nowMs = Date.now() } = {}) {
  const onlyMine = settings.onlyMine !== false;
  const args = [
    "search",
    "prs",
    "head:claude/",
    "--state=open",
    "--limit=15",
    "--json",
    "number,title,url,repository,isDraft,updatedAt,createdAt,body",
  ];
  if (onlyMine) args.push("--involves=@me");
  if (settings.claudeRepo && REPO_RE.test(settings.claudeRepo)) {
    args.push(`--repo=${settings.claudeRepo}`);
  } else if (settings.claudeOwner && OWNER_RE.test(settings.claudeOwner)) {
    args.push(`--owner=${settings.claudeOwner}`);
  }
  const stdout = await execGh(args, { ghBin, env });
  const list = JSON.parse(stdout || "[]");
  if (!Array.isArray(list)) return [];
  const filtered = settings.activeOnly === false
    ? list
    : list.filter((pr) => isActiveOrRecentAgent("OPEN", pr.updatedAt, pr.createdAt, nowMs));
  return filtered.map((pr, idx) => normalizeClaudePr(pr, idx));
}

/** GitHub comment text as Studio shows it: no spinner image, and none of the @claude plumbing. */
export function tidyGithubComment(body, isBot) {
  const text = String(body || "").replace(/[ \t]*<img\b[^>]*>/gi, "");
  return isBot ? text : text.replace(/^\s*@claude\b\s*/i, "").replace(/`(@[A-Za-z0-9][\w-]*)`/g, "$1");
}

export async function fetchGithubPrConversation(agent, { execGh = defaultExecGh, ghBin = "gh", env = process.env } = {}) {
  const repo = agent.cloudMeta?.repo || "";
  const prNumber = Number(agent.cloudMeta?.prNumber);
  if (!REPO_RE.test(repo) || !Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error("Invalid GitHub PR reference.");
  }
  const stdout = await execGh(
    [
      "pr",
      "view",
      String(prNumber),
      "--repo",
      repo,
      "--json",
      "number,title,body,author,url,isDraft,headRefName,updatedAt,createdAt,statusCheckRollup",
    ],
    { ghBin, env }
  );
  const pr = JSON.parse(stdout || "{}");
  // The REST API says whether an author is a bot, which `gh pr view` does not.
  const pages = JSON.parse((await execGh(["api", `repos/${repo}/issues/${prNumber}/comments?per_page=100`, "--paginate", "--slurp"], { ghBin, env })) || "[]");
  const merged = { ...pr, comments: pages.flat(), repo, taskState: agent.cloudMeta?.taskState || "" };
  return agent.cloudSource === "claude" ? normalizeClaudePr(merged) : normalizeCopilotPr(merged);
}

export const fetchCopilotCloudConversation = fetchGithubPrConversation;

export async function sendGithubPrFollowup(agent, message, { execGh = defaultExecGh, ghBin = "gh", env = process.env } = {}) {
  const repo = agent.cloudMeta?.repo || "";
  const prNumber = Number(agent.cloudMeta?.prNumber);
  if (!REPO_RE.test(repo) || !Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error("Invalid GitHub PR reference.");
  }
  const body =
    agent.cloudSource === "claude" && !/^\s*@claude\b/i.test(String(message || ""))
      ? `@claude ${String(message || "")}`
      : String(message || "");
  await execGh(["pr", "comment", String(prNumber), "--repo", repo, "--body", body], { ghBin, env });
  return await fetchGithubPrConversation(agent, { execGh, ghBin, env });
}

export const sendCopilotCloudFollowup = sendGithubPrFollowup;

function statusFromGenericState(rawStatus) {
  const st = String(rawStatus || "").toUpperCase();
  if (ACTIVE_STATES.has(st)) {
    return { status: "thinking", activity: st === "CREATING" ? "Starting cloud agent…" : "Working in cloud…", stateLabel: st };
  }
  if (st === "ERROR" || st === "FAILED" || st === "EXPIRED") {
    return { status: "error", activity: `Cloud agent ${st.toLowerCase()}`, stateLabel: st };
  }
  return { status: "idle", activity: "Finished", stateLabel: st || "READY" };
}

export function normalizeCursorCloudAgent(item, messages = [], index = 0) {
  const id = String(item.id || "");
  const name = String(item.name || `Cursor ${id.slice(0, 8)}`).trim();
  const repo = item.source?.repository || "";
  const shortRepo = repo ? repo.replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "") : "";
  const { status, activity, stateLabel } = statusFromGenericState(item.status);
  const normMessages = (Array.isArray(messages) ? messages : []).map((m, idx) => {
    const isUser = String(m.type || m.role || "").toLowerCase().includes("user");
    const text = String(m.text || m.content || "");
    const ts = m.createdAt ? Date.parse(m.createdAt) : Date.now();
    if (isUser) {
      return { id: m.id || `cc-u-${idx}`, role: "user", from: "You", text, ts };
    }
    return {
      id: m.id || `cc-a-${idx}`,
      role: "assistant",
      text,
      ts,
      streaming: false,
      toolCalls: [],
      parts: [{ key: "t0", type: "text", text }],
    };
  });
  if (!normMessages.length && item.summary) {
    normMessages.push({
      id: `cc-summary-${id}`,
      role: "assistant",
      text: String(item.summary),
      ts: item.createdAt ? Date.parse(item.createdAt) : Date.now(),
      streaming: false,
      toolCalls: [],
      parts: [{ key: "t0", type: "text", text: String(item.summary) }],
    });
  }
  return {
    id: sanitizeSpriteId("cursor", id),
    kind: "cloud",
    cloudSource: "cursor",
    name,
    role: shortRepo ? `${shortRepo} · ${stateLabel}` : `Grok Build · ${stateLabel}`,
    avatar: "alien",
    customAvatar: "",
    color: "#38bdf8",
    x: 140 + (index % 4) * 235,
    y: 775 + Math.floor(index / 4) * 235,
    cwd: shortRepo,
    provider: "cursor-cloud",
    modelId: "cloud-agent",
    thinkingLevel: "off",
    steeringMode: "one-at-a-time",
    followUpMode: "one-at-a-time",
    status,
    running: true,
    activity,
    lastError: status === "error" ? `Grok Build reported ${stateLabel}` : null,
    sessionFile: null,
    stats: null,
    messageCount: normMessages.length,
    messages: normMessages,
    cloudMeta: {
      source: "cursor",
      sourceLabel: "Grok Build",
      externalId: id,
      repo: shortRepo,
      title: name,
      branch: item.target?.branchName || "",
      url: item.target?.prUrl || item.target?.url || "",
      stateLabel,
      updatedAt: item.updatedAt || item.createdAt || null,
    },
  };
}

function cursorAuthHeader(apiKey) {
  return `Basic ${Buffer.from(`${apiKey}:`).toString("base64")}`;
}

function resolveCursorApiKey(settings, env = process.env) {
  return String(settings.cursorApiKey || env.CURSOR_API_KEY || "").trim();
}

export async function listCursorCloudAgents(
  settings,
  { fetchImpl = globalThis.fetch, apiBaseUrl = process.env.CURSOR_CLOUD_API_URL || DEFAULT_CURSOR_API_URL, env = process.env, nowMs = Date.now() } = {}
) {
  const apiKey = resolveCursorApiKey(settings, env);
  if (!apiKey) throw new Error("Grok Build API key is required (set in Cloud settings or CURSOR_API_KEY).");
  const base = apiBaseUrl.replace(/\/+$/, "");
  const res = await fetchImpl(`${base}/v0/agents?limit=20`, {
    headers: { Authorization: cursorAuthHeader(apiKey), Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Grok Build API error (${res.status})`);
  const data = await res.json();
  const rawList = Array.isArray(data?.agents) ? data.agents : Array.isArray(data) ? data : [];
  const activeOnly = settings.activeOnly !== undefined ? settings.activeOnly !== false : settings.cursorActiveOnly !== false;
  const filtered = activeOnly ? rawList.filter((item) => isActiveOrRecentCursorAgent(item, nowMs)) : rawList;
  return filtered.map((item, idx) => normalizeCursorCloudAgent(item, [], idx));
}

export async function fetchCursorCloudConversation(
  agent,
  settings,
  { fetchImpl = globalThis.fetch, apiBaseUrl = process.env.CURSOR_CLOUD_API_URL || DEFAULT_CURSOR_API_URL, env = process.env } = {}
) {
  const externalId = agent.cloudMeta?.externalId || "";
  if (!CURSOR_ID_RE.test(externalId)) throw new Error("Invalid Cursor cloud agent ID.");
  const apiKey = resolveCursorApiKey(settings, env);
  if (!apiKey) throw new Error("Grok Build API key is required.");
  const base = apiBaseUrl.replace(/\/+$/, "");
  const headers = { Authorization: cursorAuthHeader(apiKey), Accept: "application/json" };
  const [infoRes, convRes] = await Promise.all([
    fetchImpl(`${base}/v0/agents/${externalId}`, { headers }),
    fetchImpl(`${base}/v0/agents/${externalId}/conversation`, { headers }),
  ]);
  if (!infoRes.ok) throw new Error(`Grok Build API error (${infoRes.status})`);
  const info = await infoRes.json();
  const conv = convRes.ok ? await convRes.json() : { messages: [] };
  return normalizeCursorCloudAgent(info, conv?.messages || [], 0);
}

export async function sendCursorCloudFollowup(
  agent,
  message,
  settings,
  { fetchImpl = globalThis.fetch, apiBaseUrl = process.env.CURSOR_CLOUD_API_URL || DEFAULT_CURSOR_API_URL, env = process.env } = {}
) {
  const externalId = agent.cloudMeta?.externalId || "";
  if (!CURSOR_ID_RE.test(externalId)) throw new Error("Invalid Cursor cloud agent ID.");
  const apiKey = resolveCursorApiKey(settings, env);
  if (!apiKey) throw new Error("Grok Build API key is required.");
  const base = apiBaseUrl.replace(/\/+$/, "");
  const res = await fetchImpl(`${base}/v0/agents/${externalId}/followup`, {
    method: "POST",
    headers: {
      Authorization: cursorAuthHeader(apiKey),
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ prompt: { text: String(message || "") } }),
  });
  if (!res.ok) throw new Error(`Grok Build follow-up failed (${res.status})`);
  return await fetchCursorCloudConversation(agent, settings, { fetchImpl, apiBaseUrl, env });
}

/* Generic HTTP connector adapter (works with Claude Code remote runners, Devin, Codex, custom services) */
function customHeaders(connector) {
  const headers = { Accept: "application/json" };
  if (connector.authToken) headers.Authorization = `Bearer ${connector.authToken}`;
  return headers;
}

export function normalizeCustomCloudAgent(connector, item, messages = [], index = 0) {
  const extId = String(item.id || "");
  const name = String(item.name || `${connector.name} ${extId.slice(0, 8)}`).trim();
  const { status, activity, stateLabel } = statusFromGenericState(item.status);
  const normMessages = (Array.isArray(messages) ? messages : []).map((m, idx) => {
    const isUser = String(m.role || m.type || "").toLowerCase().includes("user");
    const text = String(m.text || m.content || "");
    const ts = m.ts || (m.createdAt ? Date.parse(m.createdAt) : Date.now());
    if (isUser) return { id: m.id || `cu-${idx}`, role: "user", from: m.from || "You", text, ts };
    return {
      id: m.id || `ca-${idx}`,
      role: "assistant",
      text,
      ts,
      streaming: false,
      toolCalls: [],
      parts: [{ key: "t0", type: "text", text }],
    };
  });
  if (!normMessages.length && item.summary) {
    normMessages.push({
      id: `ca-summary-${extId}`,
      role: "assistant",
      text: String(item.summary),
      ts: item.updatedAt ? Date.parse(item.updatedAt) : Date.now(),
      streaming: false,
      toolCalls: [],
      parts: [{ key: "t0", type: "text", text: String(item.summary) }],
    });
  }
  return {
    id: sanitizeSpriteId(`custom-${connector.id}`, extId),
    kind: "cloud",
    cloudSource: "custom",
    connectorId: connector.id,
    name,
    role: item.repo ? `${item.repo} · ${stateLabel}` : `${connector.name} · ${stateLabel}`,
    avatar: "octo",
    customAvatar: "",
    color: "#f472b6",
    x: 140 + (index % 4) * 235,
    y: 540 + Math.floor(index / 4) * 235,
    cwd: item.repo || "",
    provider: `custom-${connector.id}`,
    modelId: "cloud-agent",
    thinkingLevel: "off",
    steeringMode: "one-at-a-time",
    followUpMode: "one-at-a-time",
    status,
    running: true,
    activity,
    lastError: status === "error" ? `${connector.name} reported ${stateLabel}` : null,
    sessionFile: null,
    stats: null,
    messageCount: normMessages.length,
    messages: normMessages,
    cloudMeta: {
      source: "custom",
      connectorId: connector.id,
      sourceLabel: connector.name,
      externalId: extId,
      repo: item.repo || "",
      title: name,
      branch: item.branch || "",
      url: item.url || "",
      stateLabel,
      updatedAt: item.updatedAt || item.createdAt || null,
    },
  };
}

export async function listCustomCloudAgents(connector, settings, { fetchImpl = globalThis.fetch, nowMs = Date.now() } = {}) {
  const onlyMine = settings.onlyMine !== false;
  const activeOnly = settings.activeOnly !== false;
  const url = `${connector.baseUrl}/agents?onlyMine=${onlyMine ? "true" : "false"}`;
  const res = await fetchImpl(url, { headers: customHeaders(connector) });
  if (!res.ok) throw new Error(`${connector.name} API error (${res.status})`);
  const data = await res.json();
  const rawList = Array.isArray(data?.agents) ? data.agents : Array.isArray(data) ? data : [];
  const filtered = activeOnly
    ? rawList.filter((item) => isActiveOrRecentAgent(item.status, item.updatedAt, item.createdAt, nowMs))
    : rawList;
  return filtered.map((item, idx) => normalizeCustomCloudAgent(connector, item, item.messages || [], idx));
}

export async function fetchCustomCloudConversation(agent, connector, { fetchImpl = globalThis.fetch } = {}) {
  const extId = encodeURIComponent(agent.cloudMeta?.externalId || "");
  if (!extId) throw new Error("Invalid custom cloud agent ID.");
  const res = await fetchImpl(`${connector.baseUrl}/agents/${extId}/messages`, { headers: customHeaders(connector) });
  if (!res.ok) throw new Error(`${connector.name} messages error (${res.status})`);
  const data = await res.json();
  const msgs = Array.isArray(data?.messages) ? data.messages : Array.isArray(data) ? data : [];
  return normalizeCustomCloudAgent(
    connector,
    {
      id: agent.cloudMeta.externalId,
      name: agent.name,
      status: data?.status || agent.cloudMeta.stateLabel,
      repo: agent.cloudMeta.repo,
      branch: agent.cloudMeta.branch,
      url: agent.cloudMeta.url,
      updatedAt: data?.updatedAt || agent.cloudMeta.updatedAt,
    },
    msgs
  );
}

export async function sendCustomCloudFollowup(agent, message, connector, { fetchImpl = globalThis.fetch } = {}) {
  const extId = encodeURIComponent(agent.cloudMeta?.externalId || "");
  if (!extId) throw new Error("Invalid custom cloud agent ID.");
  const res = await fetchImpl(`${connector.baseUrl}/agents/${extId}/messages`, {
    method: "POST",
    headers: { ...customHeaders(connector), "Content-Type": "application/json" },
    body: JSON.stringify({ message: String(message || "") }),
  });
  if (!res.ok) throw new Error(`${connector.name} follow-up failed (${res.status})`);
  return await fetchCustomCloudConversation(agent, connector, { fetchImpl });
}

export function normalizeRepoSlug(raw) {
  const s = String(raw || "").trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
  if (!REPO_RE.test(s)) throw new Error("Repository must be in owner/repo format (or a GitHub repo URL).");
  return s;
}

export async function launchCursorCloudAgent(
  { prompt, repo, ref = "", createNewBranch = true, newBranchName = "", autoCreatePr = true },
  settings,
  { fetchImpl = globalThis.fetch, apiBaseUrl = process.env.CURSOR_CLOUD_API_URL || DEFAULT_CURSOR_API_URL, env = process.env } = {}
) {
  const text = String(prompt || "").trim();
  if (!text) throw new Error("A task prompt is required.");
  const slug = normalizeRepoSlug(repo);
  const cleanRef = String(ref || "").trim();
  if (cleanRef && !REF_RE.test(cleanRef)) throw new Error("Base branch contains invalid characters.");
  const cleanBranch = String(newBranchName || "").trim();
  if (cleanBranch && !REF_RE.test(cleanBranch)) throw new Error("New branch name contains invalid characters.");
  const apiKey = resolveCursorApiKey(settings, env);
  if (!apiKey) throw new Error("Grok Build API key is required (set in Cloud settings or CURSOR_API_KEY).");

  const base = apiBaseUrl.replace(/\/+$/, "");
  const target = { autoCreatePr: autoCreatePr !== false };
  if (createNewBranch !== false && cleanBranch) {
    target.branchName = cleanBranch;
  } else if (createNewBranch === false && cleanRef) {
    target.branchName = cleanRef;
  }
  const payload = {
    prompt: { text },
    source: { repository: `https://github.com/${slug}`, ...(cleanRef ? { ref: cleanRef } : {}) },
    target,
  };
  const res = await fetchImpl(`${base}/v0/agents`, {
    method: "POST",
    headers: {
      Authorization: cursorAuthHeader(apiKey),
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Grok Build launch failed (${res.status})`);
  const created = await res.json();
  return normalizeCursorCloudAgent(
    {
      ...created,
      source: created.source || payload.source,
      target: created.target || payload.target,
      status: created.status || "CREATING",
    },
    [{ id: `cc-init-${Date.now()}`, type: "user_message", text, createdAt: new Date().toISOString() }],
    0
  );
}

export async function launchCopilotCloudAgent(
  { prompt, repo, ref = "" },
  { execGh = defaultExecGh, ghBin = "gh", env = process.env } = {}
) {
  const text = String(prompt || "").trim();
  if (!text) throw new Error("A task prompt is required.");
  const slug = normalizeRepoSlug(repo);
  const cleanRef = String(ref || "").trim();
  if (cleanRef && !REF_RE.test(cleanRef)) throw new Error("Base branch contains invalid characters.");
  const args = ["agent-task", "create", text, "-R", slug];
  if (cleanRef) args.push("--base", cleanRef);
  const stdout = await execGh(args, { ghBin, env });
  const url = String(stdout || "").trim().split(/\s+/).find((s) => /^https?:\/\//i.test(s)) || "";
  return { repo: slug, url };
}

export async function launchClaudeCloudAgent(
  { title, prompt, repo },
  { execGh = defaultExecGh, ghBin = "gh", env = process.env } = {}
) {
  const text = String(prompt || "").trim();
  if (!text) throw new Error("A task prompt is required.");
  const slug = normalizeRepoSlug(repo);
  const derivedTitle = String(title || "").trim() || text.split("\n")[0].slice(0, 80);
  const body = /@claude\b/i.test(text) ? text : `@claude\n\n${text}`;
  const stdout = await execGh(
    ["issue", "create", "--repo", slug, "--title", derivedTitle, "--body", body],
    { ghBin, env }
  );
  const issueUrl = String(stdout || "").trim().split(/\s+/).find((s) => /^https?:\/\//i.test(s)) || "";
  return { repo: slug, title: derivedTitle, issueUrl };
}

export async function listGithubRepos({ execGh = defaultExecGh, ghBin = "gh", env = process.env } = {}) {
  const stdout = await execGh(
    ["api", "user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member"],
    { ghBin, env }
  );
  const raw = JSON.parse(stdout || "[]");
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const repos = [];
  for (const r of raw) {
    const fullName = String(r?.full_name || r?.nameWithOwner || "").trim();
    if (!fullName || seen.has(fullName) || !REPO_RE.test(fullName)) continue;
    seen.add(fullName);
    repos.push({
      fullName,
      defaultBranch: String(r?.default_branch || r?.defaultBranchRef?.name || "main").trim() || "main",
    });
  }
  return repos;
}

export async function listGithubBranches(repo, { execGh = defaultExecGh, ghBin = "gh", env = process.env } = {}) {
  const slug = normalizeRepoSlug(repo);
  const stdout = await execGh(["api", `repos/${slug}/branches?per_page=100`], { ghBin, env });
  const raw = JSON.parse(stdout || "[]");
  if (!Array.isArray(raw)) return [];
  const names = raw.map((b) => String(b?.name || "").trim()).filter(Boolean);
  names.sort((a, b) => {
    const rank = (x) => (x === "main" ? 0 : x === "master" ? 1 : 2);
    return rank(a) - rank(b) || a.localeCompare(b);
  });
  return names;
}

export function cloudAgentSummary(agent) {
  const { messages, ...rest } = agent;
  return { ...rest, messageCount: Array.isArray(messages) ? messages.length : 0 };
}
