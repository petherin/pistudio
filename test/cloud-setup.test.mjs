import test from "node:test";
import assert from "node:assert/strict";

import { cloudSetupSteps } from "../lib/cloud-setup.mjs";

const gh = (answers) => async (args) => {
  const key = Object.keys(answers).find((k) => args.join(" ").startsWith(k));
  if (!key) throw new Error("HTTP 401");
  return answers[key];
};
const states = (steps) => steps.map((s) => s.state);

test("Cursor: the key is tested without being returned", async () => {
  assert.deepEqual(states(await cloudSetupSteps("cursor")), ["todo", "check"]);
  const ok = await cloudSetupSteps("cursor", { apiKey: "dummy-key", fetchImpl: async () => ({ ok: true }) });
  assert.deepEqual(states(ok), ["done", "check"]);
  assert.doesNotMatch(JSON.stringify(ok), /dummy-key/);
  const bad = await cloudSetupSteps("cursor", { apiKey: "dummy-key", fetchImpl: async () => ({ ok: false, status: 401 }) });
  assert.equal(bad[0].state, "todo");
});

test("Copilot: an access token is not enough, and old gh is flagged", async () => {
  const pat = await cloudSetupSteps("copilot", { execGh: gh({ "api user": "me", "--version": "gh version 2.46.0", "auth token": "github_pat_x" }) });
  assert.deepEqual(states(pat), ["todo", "todo", "check"]);
  const browser = await cloudSetupSteps("copilot", { execGh: gh({ "api user": "me", "--version": "gh version 2.97.0", "auth token": "gho_dummy" }) });
  assert.deepEqual(states(browser), ["done", "done", "check"]);
  assert.doesNotMatch(JSON.stringify(browser), /gho_dummy/);
});

test("Claude: sign-in first, then the workflow on the chosen repository", async () => {
  assert.deepEqual(states(await cloudSetupSteps("claude", { execGh: gh({}) })), ["todo", "check"]);
  const missing = await cloudSetupSteps("claude", {
    repo: "acme-org/demo",
    execGh: async (args) => {
      if (args[1] === "user") return "me";
      if (args[1] === "repos/acme-org/demo") return "acme-org/demo";
      throw new Error("HTTP 404");
    },
  });
  assert.deepEqual(states(missing), ["done", "todo"]);
});

test("a missing GitHub CLI asks to install it, with a command for the platform", async () => {
  const noGh = async () => {
    throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
  };
  const claude = await cloudSetupSteps("claude", { execGh: noGh, platform: "darwin" });
  assert.equal(claude[0].title, "Install the GitHub CLI");
  assert.equal(claude[0].command, "brew install gh");
  assert.match(claude[1].detail, /Install the GitHub CLI first/);
  const copilot = await cloudSetupSteps("copilot", { execGh: noGh, platform: "linux" });
  assert.deepEqual(states(copilot), ["todo", "todo", "check"]);
  assert.equal(copilot[0].title, "Install the GitHub CLI");
  assert.equal(copilot[0].command, undefined);
  assert.equal(copilot[0].link, "https://cli.github.com");
});
