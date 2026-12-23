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

const GH_INSTALL = { darwin: "brew install gh", win32: "winget install --id GitHub.cli" };
const GH_UPGRADE = { darwin: "brew upgrade gh", win32: "winget upgrade --id GitHub.cli" };

/** Runs gh --version; returns the output, "" if gh failed, or null if gh isn't installed. */
async function ghVersion(gh) {
  try {
    return String(await gh(["--version"]));
  } catch (err) {
    return err?.code === "ENOENT" ? null : "";
  }
}

export async function cloudSetupSteps(source, opts = {}) {
  const { repo = "", execGh = defaultExecGh, ghBin = "gh", env = process.env, apiKey = "", cursorApiUrl = "https://api.cursor.com", fetchImpl = globalThis.fetch, platform = process.platform } = opts;
  const gh = (args) => execGh(args, { ghBin, env });

  if (source === "cursor") {
    let key = step("Add your API key", "todo", "Create a key, then paste it into Cloud settings.", {
      link: "https://grok.com/dashboard/api-keys", linkLabel: "Create an API key",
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
      step("Connect your GitHub account", "check", "Give Grok Build (formerly Cursor) access to the repository.", { link: "https://cursor.com/docs/cloud-agents", linkLabel: "Cloud agent guide" }),
    ];
  }

  if (source !== "claude" && source !== "copilot") throw new Error('source must be "cursor", "copilot", or "claude"');

  const versionOut = await ghVersion(gh);
  const installGh = step("Install the GitHub CLI", "todo", "Install it, open a new terminal, then check again.", {
    link: "https://cli.github.com", linkLabel: "GitHub CLI downloads",
    ...(GH_INSTALL[platform] ? { command: GH_INSTALL[platform] } : {}),
  });
  const signedIn = versionOut !== null && (await attempt(() => gh(["api", "user", "--jq", ".login"]))) !== null;
  const signIn =
    versionOut === null
      ? installGh
      : signedIn
        ? step("Signed in to GitHub", "done")
        : step("Sign in to GitHub", "todo", "Click Sign in to GitHub, or run this in a terminal, then check again.", { command: "gh auth login --web", action: "github-login" });

  if (source === "claude") {
    let workflow;
    if (!signedIn) workflow = step("Add Claude to the repository", "check", versionOut === null ? "Install the GitHub CLI first." : "Sign in to GitHub first.");
    else if (!String(repo).trim()) workflow = step("Add Claude to the repository", "check", "Choose a repository above to check it.");
    else {
      try {
        const slug = normalizeRepoSlug(repo);
        await gh(["api", `repos/${slug}`, "--jq", ".full_name"]);
        await checkClaudeSetup(slug, { execGh, ghBin, env });
        workflow = step("Claude is set up on this repository", "done");
      } catch (err) {
        workflow = /not set up/i.test(err.message)
          ? step(
              "Add Claude to the repository",
              "todo",
              "Once per repository. If you don't have Claude Code, install it with: npm install -g @anthropic-ai/claude-code. Then, in a copy of the repository, run claude, type /install-github-app, and merge the pull request it prepares.",
              {
                command: "claude",
                link: "https://github.com/anthropics/claude-code-action#quickstart", linkLabel: "Claude setup guide",
              }
            )
          : step("Add Claude to the repository", "check", "Couldn't open that repository. Check the name and your access.");
      }
    }
    return [signIn, workflow];
  }

  const version = /gh version (\d+)\.(\d+)/.exec(versionOut || "");
  const recent = version && (Number(version[1]) > 2 || (Number(version[1]) === 2 && Number(version[2]) >= 80));
  // Only the prefix is looked at; the token itself never leaves this function.
  const browserLogin = /^gh[ou]_/.test(((await attempt(() => gh(["auth", "token"]))) || "").trim());
  return [
    versionOut === null
      ? installGh
      : recent
        ? step("GitHub CLI is new enough", "done")
        : step("Update the GitHub CLI to 2.80 or later", "todo", "Update it, then check again.", {
            link: "https://cli.github.com", linkLabel: "GitHub CLI downloads",
            ...(GH_UPGRADE[platform] ? { command: GH_UPGRADE[platform] } : {}),
          }),
    signedIn && browserLogin
      ? step("Signed in to GitHub through the browser", "done")
      : step("Sign in to GitHub through the browser", "todo", "Copilot doesn't accept access tokens. Unset GH_TOKEN if you use it, then click Sign in to GitHub or run this.", {
          command: "gh auth login --web",
          ...(versionOut === null ? {} : { action: "github-login" }),
        }),
    step("Have a paid Copilot plan with the cloud agent turned on", "check", "", { link: "https://github.com/settings/copilot", linkLabel: "Copilot settings" }),
  ];
}
