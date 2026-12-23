import test from "node:test";
import assert from "node:assert/strict";

import { relayReplyHint, AutoRelayBudget, parseCloudAskDirectives, formatCloudRelayPreamble } from "../lib/cloud-relay.mjs";
import { quietMentions } from "../lib/claude-tasks.mjs";
import { tidyGithubComment } from "../lib/cloud-agents.mjs";

const agents = new Map([["phil", { id: "phil", name: "Phil" }], ["jim", { id: "jim", name: "Jim" }]]);

test("automatic messages stop until a person writes again", () => {
  const budget = new AutoRelayBudget(2);
  assert.deepEqual([budget.take("a"), budget.take("a"), budget.take("a")], [true, true, false]);
  budget.reset("a");
  assert.equal(budget.take("a"), true);
});

test("GitHub-safe relay lines say whether a reply is wanted", () => {
  const asks = parseCloudAskDirectives("to:phil: hi\nask:jim: which branch?\nto:nobody: x", agents);
  assert.deepEqual(asks.map((a) => [a.target, a.expectsReply]), [["phil", false], ["jim", true]]);
  assert.doesNotMatch(formatCloudRelayPreamble([...agents.values()], "", { github: true }), /@[a-z<]/);
});

test("names are quoted so GitHub does not notify real users", () => {
  assert.equal(quietMentions("@claude say hi to @phil and `@jim`, me@example.com"), "@claude say hi to `@phil` and `@jim`, me@example.com");
});

test("GitHub comments are shown without the spinner image or @claude plumbing", () => {
  assert.equal(tidyGithubComment('Working… <img src="x" width="14px" />', true), "Working…");
  assert.equal(tidyGithubComment("@claude say hi to `@jim`", false), "say hi to @jim");
});

test("a GitHub agent is told to answer without asking for another reply", () => {
  const hint = relayReplyHint("Phil", "phil", { github: true });
  assert.match(hint, /to:phil:/);
  assert.doesNotMatch(hint, /ask:phil|@/);
  assert.match(relayReplyHint("Phil", "phil"), /@ask\[phil\]/);
});
