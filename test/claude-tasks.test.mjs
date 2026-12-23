import test from "node:test";
import assert from "node:assert/strict";

import { checkClaudeSetup, fetchClaudeTask, normalizeClaudeTask, sendClaudeTaskFollowup, issueNumberFromUrl } from "../lib/claude-tasks.mjs";

const WORKFLOW = "on:\n  issues:\n    types: [opened]\nsteps:\n  - uses: anthropics/claude-code-action@v1\n";
const now = Date.parse("2026-12-23T12:00:00Z");
const task = { repo: "acme-org/demo", number: 7, title: "Add docs", prompt: "Add docs", createdAt: "2026-12-23T11:59:00Z" };
const bot = (body) => ({ id: 1, user: { login: "claude[bot]", type: "Bot" }, body, created_at: "2026-12-23T11:59:30Z" });

test("setup check blocks only when no workflow answers @claude", async () => {
  const repoWith = (text) => async (args) =>
    args[1].endsWith("workflows") ? JSON.stringify([{ name: "claude.yml", path: ".github/workflows/claude.yml" }]) : text;
  await checkClaudeSetup("acme-org/demo", { execGh: repoWith(WORKFLOW) });
  await assert.rejects(checkClaudeSetup("acme-org/demo", { execGh: repoWith("on: push\n") }), /install-github-app/);
  await assert.rejects(checkClaudeSetup("acme-org/demo", { execGh: async () => { throw new Error("gh: Not Found (HTTP 404)"); } }), /not set up/);
  await checkClaudeSetup("acme-org/demo", { execGh: async () => { throw new Error("HTTP 403: forbidden"); } });
});

test("a task moves from waiting to working to ready for a pull request", () => {
  const state = (comments, extra = {}) => normalizeClaudeTask(task, { comments, ...extra }, now);
  assert.equal(state([]).activity, "Waiting for Claude to start…");
  assert.equal(state([bot("Claude Code is working…")]).activity, "Claude is working…");
  const ready = state([bot("**Claude finished** `claude/issue-7-20261223-1159`")]);
  assert.equal(ready.status, "idle");
  assert.equal(ready.cloudMeta.linkLabel, "Create PR ↗");
  assert.match(ready.cloudMeta.url, /compare\/claude\/issue-7-20261223-1159/);
  const open = state([bot("**Claude finished** `claude/issue-7-20261223-1159`")], { pr: { number: 9, html_url: "https://github.com/acme-org/demo/pull/9" } });
  assert.equal(open.cloudMeta.linkLabel, "Open PR ↗");
  assert.equal(normalizeClaudeTask(task, {}, now + 10 * 60_000).status, "error");
  assert.equal(issueNumberFromUrl("https://github.com/acme-org/demo/issues/7"), 7);
});

test("fetching reports closed work, and follow-ups mention @claude", async () => {
  const calls = [];
  const execGh = async (args) => {
    calls.push(args);
    if (args[1].includes("/comments")) return JSON.stringify([bot("**Claude finished** `claude/issue-7-x`")]);
    if (args[1].includes("/pulls")) return JSON.stringify([{ number: 9, state: "closed", html_url: "https://github.com/acme-org/demo/pull/9" }]);
    return JSON.stringify({ title: "Add docs", state: "open", body: "@claude add docs" });
  };
  const result = await fetchClaudeTask(task, { execGh, nowMs: now });
  assert.equal(result.closed, true);
  await sendClaudeTaskFollowup(result.agent, "tidy it", { execGh, nowMs: now });
  assert.ok(calls.some((a) => a.includes("body=@claude tidy it")));
});
