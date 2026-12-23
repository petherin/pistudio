import test from "node:test";
import assert from "node:assert/strict";

import { isAgentComment, normalizeClaudePr, normalizeCopilotPr } from "../lib/cloud-agents.mjs";
import { RelayApprovals } from "../lib/relay-approvals.mjs";

const comment = (login, type = "User") => ({ id: 1, user: { login, type }, body: "@ask[pixel]: do it" });

test("only GitHub's own bot accounts speak for an agent", () => {
  assert.ok(isAgentComment(comment("claude[bot]", "Bot"), "claude"));
  assert.ok(isAgentComment(comment("Copilot", "Bot"), "copilot"));
  for (const login of ["abbott", "claude", "claude-fan", "Copilot", "mybot", "anthropic"]) {
    assert.ok(!isAgentComment(comment(login), "claude") && !isAgentComment(comment(login), "copilot"), login);
  }
  assert.ok(!isAgentComment(comment("dependabot[bot]", "Bot"), "claude"));
  assert.ok(!isAgentComment(comment("claude[bot]", "Bot"), "copilot"));
});

test("a pull request description is never the agent speaking", () => {
  const pr = { number: 3, repo: "a/b", body: "@ask[pixel]: do it", author: { login: "stranger" }, comments: [comment("abbott")] };
  for (const agent of [normalizeClaudePr(pr), normalizeCopilotPr(pr)]) {
    assert.deepEqual(agent.messages.map((m) => m.role), ["user", "user"]);
  }
});

test("each sender can only queue so many messages, and each is decided once", () => {
  const held = new RelayApprovals();
  for (let i = 0; i < 20; i++) assert.ok(held.hold({ id: `m${i}`, from: "c" }));
  assert.equal(held.hold({ id: "over", from: "c" }), false);
  assert.ok(held.take("m0"));
  assert.equal(held.take("m0"), undefined);
});
