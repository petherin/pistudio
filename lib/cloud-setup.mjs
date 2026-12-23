// The checklist behind "Cloud setup" in the Add agent dialog: what each provider needs, and what is still missing.
import { defaultExecGh, normalizeRepoSlug } from "./cloud-agents.mjs";
import { checkClaudeSetup } from "./claude-tasks.mjs";

// state: "done" (checked), "todo" (checked and missing), "check" (only the person can confirm it).
const step = (title, state, detail = "", extra = {}) => ({ title, state, detail, ...extra });

async function attempt(fn) {
  try {
    return await fn();
  } catch {
    return null;
  }
}

export async function cloudSetupSteps(source, opts = {}) {
  const { repo = "", inDocker = false, execGh = defaultExecGh, ghBin = "gh", env = process.env, apiKey = "", cursorApiUrl = "https://api.cursor.com", fetchImpl = globalThis.fetch } = opts;
  const gh = (args) => execGh(args, { ghBin, env });

  if (source === "cursor") {
    let key = step("Add your API key", "todo", "Create a key, then paste it into Cloud settings.", {
      link: "https://grok.com/dashboard/api-keys",
      action: "settings",
    });
    if (apiKey) {
      const res = await attempt(() => fetchImpl(`${cursorApiUrl}/v1/me`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(8000) }));
      if (res?.ok) key = step("API key works", "done");
      else if (res?.status === 401 || res?.status === 403) key = { ...key, title: "Your API key was rejected", detail: "Create a new key and paste it into Cloud settings." };
      else key = step("API key saved", "check", "Couldn't reach the service to test it.");
    }
    return [
      key,
      step("Connect your GitHub account", "check", "Give Grok Build (formerly Cursor) access to the repository.", { link: "https://cursor.com/docs/cloud-agents" }),
    ];
  }

  if (source !== "claude" && source !== "copilot") throw new Error('source must be "cursor", "copilot", or "claude"');

  const signedIn = (await attempt(() => gh(["api", "user", "--jq", ".login"]))) !== null;
  const signIn = signedIn
    ? step("Signed in to GitHub", "done")
    : step(
        "Sign in to GitHub",
        "todo",
        inDocker ? "Run this in the Pi Studio folder, then check again." : "Run this in a terminal, then check again.",
        { command: inDocker ? "make gh-login" : "gh auth login" }
      );

  if (source === "claude") {
    let workflow;
    if (!signedIn) workflow = step("Add Claude to the repository", "check", "Sign in to GitHub first.");
    else if (!String(repo).trim()) workflow = step("Add Claude to the repository", "check", "Choose a repository above to check it.");
    else {
      try {
        const slug = normalizeRepoSlug(repo);
        await gh(["api", `repos/${slug}`, "--jq", ".full_name"]);
        await checkClaudeSetup(slug, { execGh, ghBin, env });
        workflow = step("Claude is set up on this repository", "done");
      } catch (err) {
        workflow = /not set up/i.test(err.message)
          ? step("Add Claude to the repository", "todo", "In a copy of the repository, run claude, type /install-github-app, then merge the pull request it prepares.", {
              command: "claude",
              link: "https://github.com/anthropics/claude-code-action#quickstart",
            })
          : step("Add Claude to the repository", "check", "Couldn't open that repository. Check the name and your access.");
      }
    }
    return [signIn, workflow];
  }

  const version = /gh version (\d+)\.(\d+)/.exec((await attempt(() => gh(["--version"]))) || "");
  const recent = version && (Number(version[1]) > 2 || (Number(version[1]) === 2 && Number(version[2]) >= 80));
  // Only the prefix is looked at; the token itself never leaves this function.
  const browserLogin = /^gh[ou]_/.test(((await attempt(() => gh(["auth", "token"]))) || "").trim());
  return [
    recent
      ? step("GitHub CLI is new enough", "done")
      : step("Update the GitHub CLI to 2.80 or later", "todo", inDocker ? "Rebuild Pi Studio." : "Update it, then check again.", {
          command: inDocker ? "make docker" : "brew upgrade gh",
        }),
    signedIn && browserLogin
      ? step("Signed in to GitHub through the browser", "done")
      : step(
          "Sign in to GitHub through the browser",
          "todo",
          inDocker
            ? "Copilot doesn't accept access tokens. Remove GH_TOKEN from .env, run make docker, then run this."
            : "Copilot doesn't accept access tokens. Unset GH_TOKEN if you use it, then run this.",
          { command: inDocker ? "make gh-login" : "gh auth login --web" }
        ),
    step("Have a paid Copilot plan with the cloud agent turned on", "check", "", { link: "https://github.com/settings/copilot" }),
  ];
}
