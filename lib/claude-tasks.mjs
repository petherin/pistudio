/**
 * Claude tasks launched from Studio. Each one is a GitHub issue that the repo's
 * Claude workflow answers. Studio remembers the issues it opened, so an agent
 * can appear as soon as it is launched rather than once a pull request exists.
 */
import fs from "node:fs";

import { defaultExecGh, isAgentComment, normalizeRepoSlug, tidyGithubComment } from "./cloud-agents.mjs";

const QUIET_MS = 5 * 60_000;

export const CLAUDE_SETUP_STEPS = (slug) =>
  [
    `Claude is not set up on ${slug} yet, so nothing would answer. No issue was created.`,
    "1. In a clone of that repository, run: claude",
    "2. Type: /install-github-app",
    "   If it says a scope is missing, run: gh auth refresh -h github.com -s repo,workflow",
    "3. Choose the @claude workflow and sign in with your Claude subscription or an API key.",
    "4. Merge the pull request it prepares, then launch again.",
  ].join("\n");

/**
 * Throws setup steps if no workflow on the default branch answers @claude in new issues.
 * Other errors, such as a token that may not read the files, do not block the launch.
 */
export async function checkClaudeSetup(repo, { execGh = defaultExecGh, ghBin = "gh", env = process.env } = {}) {
  const slug = normalizeRepoSlug(repo);
  const api = (args) => execGh(["api", ...args], { ghBin, env });
  try {
    const files = JSON.parse(await api([`repos/${slug}/contents/.github/workflows`]));
    for (const file of files) {
      if (!/\.ya?ml$/i.test(file.name)) continue;
      const text = await api([`repos/${slug}/contents/${file.path}`, "-H", "Accept: application/vnd.github.raw+json"]);
      if (text.includes("anthropics/claude-code-action") && /^\s+issues:/m.test(text)) return;
    }
  } catch (err) {
    if (!/HTTP 404/.test(err.message)) return;
  }
  throw new Error(CLAUDE_SETUP_STEPS(slug));
}

export function loadClaudeTasks(file) {
  try {
    const list = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(list) ? list.filter((t) => t?.repo && Number.isInteger(t?.number)) : [];
  } catch {
    return [];
  }
}

export function saveClaudeTasks(file, tasks) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(tasks, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function issueNumberFromUrl(url) {
  const n = Number(/\/issues\/(\d+)/.exec(String(url || ""))?.[1]);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/** The sprite for one task, from what GitHub returned. */
export function normalizeClaudeTask(task, { issue = {}, comments = [], pr = null } = {}, nowMs = Date.now()) {
  const { repo, number } = task;
  const at = (s) => (s ? Date.parse(s) : nowMs);
  const say = (id, role, text, ts, from) =>
    role === "assistant"
      ? { id, role, text, ts, streaming: false, toolCalls: [], parts: [{ key: "t0", type: "text", text }] }
      : { id, role, text, ts, from };

  const messages = [say(`claude-issue-${number}`, "user", String(issue.body || task.prompt || ""), at(issue.created_at), issue.user?.login || "You")];
  comments.forEach((c, i) => {
    const bot = isAgentComment(c, "claude");
    messages.push(say(`claude-c-${c.id ?? i}`, bot ? "assistant" : "user", tidyGithubComment(c.body, bot), at(c.created_at), c.user?.login || "commenter"));
  });

  const replies = comments.filter((c) => isAgentComment(c, "claude"));
  const last = replies.at(-1)?.body || "";
  const branch = replies.map((c) => /claude\/issue-\d+-[\w-]+/.exec(c.body || "")?.[0]).filter(Boolean).at(-1) || "";
  const issueUrl = `https://github.com/${repo}/issues/${number}`;

  let status = "thinking";
  let activity = "Waiting for Claude to start…";
  let url = issueUrl;
  let linkLabel = "Open issue ↗";
  // A follow-up that Claude has not answered yet.
  const newest = comments.at(-1);
  const waiting = newest && !isAgentComment(newest, "claude") && /@claude\b/i.test(newest.body || "");
  if (waiting && nowMs - at(newest.created_at) <= QUIET_MS) {
    activity = "Waiting for Claude to reply…";
  } else if (/Claude encountered an error/i.test(last)) {
    status = "error";
    activity = "Claude hit an error. See its reply.";
  } else if (/Claude finished/i.test(last)) {
    status = "idle";
    activity = "Claude replied";
  } else if (last) {
    activity = "Claude is working…";
  } else if (nowMs - at(issue.created_at || task.createdAt) > QUIET_MS) {
    status = "error";
    activity = "No reply from Claude. Check the repository's Actions tab.";
    url = `https://github.com/${repo}/actions`;
    linkLabel = "Open Actions ↗";
  }
  if (pr) {
    url = pr.html_url;
    linkLabel = "Open PR ↗";
    if (status === "idle") activity = "Pull request open";
  } else if (status === "idle" && branch) {
    activity = "Ready: create the pull request";
    url = `https://github.com/${repo}/compare/${branch}?quick_pull=1`;
    linkLabel = "Create PR ↗";
  }

  const title = String(issue.title || task.title || `Issue #${number}`);
  return {
    id: `cloud-claude-issue-${repo}-${number}`.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    kind: "cloud",
    cloudSource: "claude",
    name: title.slice(0, 28),
    role: `${repo.split("/")[1]} · Claude Code`,
    avatar: "owl",
    customAvatar: "",
    color: "#f59e0b",
    x: 190,
    y: 775,
    cwd: repo,
    provider: "claude-cloud",
    modelId: "cloud-agent",
    thinkingLevel: "off",
    steeringMode: "one-at-a-time",
    followUpMode: "one-at-a-time",
    status,
    running: true,
    activity,
    lastError: status === "error" ? activity : null,
    sessionFile: null,
    stats: null,
    messageCount: messages.length,
    messages,
    cloudMeta: {
      source: "claude",
      sourceLabel: "Claude Code",
      repo,
      issueNumber: number,
      prNumber: pr?.number || 0,
      title,
      branch,
      url,
      linkLabel,
      stateLabel: activity,
      updatedAt: comments.at(-1)?.updated_at || issue.updated_at || task.createdAt || null,
    },
  };
}

/** Reads a task from GitHub. `closed` is true once its issue or pull request is done with. */
export async function fetchClaudeTask(task, { execGh = defaultExecGh, ghBin = "gh", env = process.env, nowMs = Date.now() } = {}) {
  const slug = normalizeRepoSlug(task.repo);
  const get = async (path) => JSON.parse(await execGh(["api", path], { ghBin, env }));
  const issue = await get(`repos/${slug}/issues/${task.number}`);
  const comments = await get(`repos/${slug}/issues/${task.number}/comments?per_page=100`);
  const draft = normalizeClaudeTask(task, { issue, comments }, nowMs);
  let pr = null;
  if (draft.cloudMeta.branch) {
    const owner = slug.split("/")[0];
    pr = (await get(`repos/${slug}/pulls?state=all&head=${owner}:${draft.cloudMeta.branch}`))[0] || null;
  }
  return {
    agent: normalizeClaudeTask(task, { issue, comments, pr }, nowMs),
    closed: pr ? pr.state === "closed" : issue.state === "closed",
  };
}

/** Wraps @names (other than @claude) in code so GitHub does not notify real users. */
export function quietMentions(text) {
  return String(text || "").replace(/(^|[^\w`])@(?!claude\b)([A-Za-z0-9][\w-]*)/g, "$1`@$2`");
}

export async function sendClaudeTaskFollowup(agent, message, opts = {}) {
  const { execGh = defaultExecGh, ghBin = "gh", env = process.env } = opts;
  const { repo, issueNumber } = agent.cloudMeta;
  const slug = normalizeRepoSlug(repo);
  const body = /^\s*@claude\b/i.test(message) ? message : `@claude ${message}`;
  await execGh(["api", `repos/${slug}/issues/${issueNumber}/comments`, "-f", `body=${body}`], { ghBin, env });
  return (await fetchClaudeTask({ repo: slug, number: issueNumber }, opts)).agent;
}
