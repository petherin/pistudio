![Pi Studio logo: a smiling yellow pi sticker on a green cutting mat, next to fox, robot and wizard agent stickers](docs/banner.svg)

# Pi Studio

> [!NOTE]
> **Not an official Pi add-on.** Pi Studio is an independent open-source project and is not made, endorsed, or supported by the Pi team. "Pi Studio" is only our working name for it.

Visual multi-agent UI backed by real `pi --mode rpc` subprocesses.

![Pi Studio walkthrough: adding two agents called Scout and Reviewer on different models, asking Scout about a bug, Scout messaging Reviewer for a second opinion, answering Scout's question, then the slash commands, the Work panel and the light theme](docs/demo.gif)

*The app and the messages between agents are real. The agents' replies and the Work panel's tickets are made up.*

## Quick start

You need three things: **Node.js**, the **Pi CLI**, and an **AI provider** for Pi. Pi Studio doesn't include Pi, so install it yourself first.

### 1. Install Node.js 22.19 or later

```bash
node --version          # should print v22.19 or later
```

If it's missing or older, install the current LTS from [nodejs.org](https://nodejs.org), or use a version manager:

```bash
brew install node                      # macOS with Homebrew
nvm install 24 && nvm use 24           # nvm (this repo's .nvmrc says 24, so `nvm use` works here too)
```

### 2. Install Pi

```bash
curl -fsSL https://pi.dev/install.sh | sh                 # macOS / Linux
powershell -c "irm https://pi.dev/install.ps1 | iex"      # Windows
```

Or with npm: `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`. Then open a **new** terminal and check it:

```bash
pi --version
```

### 3. Connect an AI provider

Do one of these:

- Run `pi`, type `/login`, and follow the prompts (subscription or API key). Type `/quit` when done.
- Or, with Pi installed, run Studio (step 4) and add an Anthropic or OpenAI API key under **Providers**.
- Or, for example, `pi auth login github-copilot`.

*Optional, Cursor models:* use **Providers → cursor → Sign in** in Pi Studio. The Cursor extension is bundled; see [Cursor extension](#cursor-extension) if you already installed `pi-cursor-oauth` yourself.

### 4. Run Pi Studio

With [git](https://git-scm.com) installed, one command fetches and starts it:

```bash
npx github:petherin/pistudio
```

Run it from the folder you want new agents to start in, then open **http://127.0.0.1:4173**. Press `Ctrl+C` to stop it. It saves your agents, settings and chats in `~/.pistudio`, so they survive updates. npm may keep using the copy it already downloaded; to get the latest, run `npx github:petherin/pistudio#main` after `npm cache clean --force`.

Or clone it, if you want to change the code:

```bash
git clone https://github.com/petherin/pistudio.git
cd pistudio
make run        # same as: npm install && npm start
```

`npm install` fetches Studio's own dependencies (Express and Protobuf). Then open **http://127.0.0.1:4173**. `make` on its own lists the targets. Use `PORT=4174 npm start` for another port.

### Stop and restart

- **Stop:** press `Ctrl+C` in the terminal running Studio. This also stops its agents.
- **Restart:** in the Pi Studio folder, run `make run` (or `npm start`) again, then reload the page. Your agents and their chats come back.
- **Restart after a change:** restart Studio after installing or updating Pi, Node or the GitHub CLI, changing `GH_TOKEN`, or pulling new code (`git pull`, then `make run`, which also runs `npm install`).
- **Restart one agent:** use **Restart Pi** in that agent's chat `…` menu. Studio keeps running.

If Pi isn't installed, Studio prints the install command in the terminal and on each agent.

### Point an agent at a repository

Click **+**, give the agent a name, and paste the repository's path into **Folder**, for example `~/code/my-repo`. The agent starts there. Leave it blank to use the folder Studio was started from.

Agents run as you, so they can read, change and run things anywhere your user account can, not only in that folder.

## Features

- **Interactive pan/zoom canvas** — 16 built-in SVG character sprites + custom image upload, drag to arrange, two-finger scroll / drag empty space to pan, `Cmd/Ctrl + scroll` or pinch to zoom, Dark/Light theme toggle. The mat keeps every agent in frame until you pan or zoom.
- **Live agent states** — an idle agent is still; it moves and speaks only while waking up, thinking, running tools, messaging another agent, waiting on a dialog, finishing, or failing. Streaming replies appear in its speech bubble, and an agent that finishes while you are elsewhere shows **New reply** until you open it.
- **Questions wait for you** — when an agent asks for a decision, the question survives a page reload, shows in every open tab, and is counted in the tab title.
- **Full Pi controls per sprite** — click any sprite to open its resizable chat drawer:
  - Streaming Markdown replies with Copy buttons on code blocks & expandable tool-call chips
  - A live work log of the agent's thinking, progress updates, and tools, which folds away above the final reply when the turn ends
  - Model filter/switcher, thinking level, `/commands` & skills picker, direct `!ls` bash execution, image paste (`Cmd+V`), all in the composer
  - While an agent is working, `Enter` redirects it after its current step and `Option+Enter` queues a follow-up
  - Persistent roster (`agents.json`) and per-sprite sessions (`.sessions/<id>/`) with **New session**, **Sessions and forks**, **Compact context**, and **Restart Pi** in the chat's `…` menu. If Pi stops, the chat keeps its history and offers **Restart**
  - **Edit agent** (in the same menu) to customize name, role, character/image, color, `cwd`, `--tools`, and system prompt
- **Agent-to-agent comms** — every sprite loads `extensions/agent-mesh.ts` (`list_agents` + `message_agent`). Click **Run demo** in the **Between agents** panel to watch two sprites talk to each other.
- **Optional Work panel** — read-only view of a local markdown ticket tracker (**Resume Here** + **Summary Board**), configured per machine in gitignored `settings.local.json`.
- **Optional Cloud agents** — launch Claude Code, GitHub Copilot or Grok Build agents from **+ → Cloud**, watch them on the mat, read their replies, open their pull requests and send follow-ups. See [Cloud agents](#cloud-agents).

## What it may cost

Pi Studio is free. The models and services behind the agents may not be. These are the rules as of December 2026, and they change, so check the provider's own page and set a spending limit where it offers one.

| Agent | Who bills you | What to watch |
|---|---|---|
| **Local, with an API key** | The model provider, per token | The provider's billing page |
| **Local, with a Claude subscription** | Anthropic, as **extra usage** per token, not from your plan's limits | [Claude usage settings](https://claude.ai/settings/usage) |
| **Local, with another subscription** | Depends on the provider's plan and its rules for third-party tools | The provider's usage page |
| **Claude Code (cloud)** | Anthropic (your API key per token, or your subscription's limits, depending on how you set it up) and GitHub Actions minutes, which are free on standard runners for public repositories | [Claude usage](https://claude.ai/settings/usage) or [API console](https://platform.claude.com), and [GitHub billing](https://github.com/settings/billing) |
| **GitHub Copilot (cloud)** | GitHub AI credits from your plan, then extra spend if you allow it. Private repositories can also use Actions minutes | [Copilot billing](https://docs.github.com/en/copilot/concepts/billing-and-usage/individuals/billing) |
| **Grok Build (cloud)** | Your Grok plan (cloud agents need a paid tier). Some third-party models are billed separately | [Grok dashboard](https://grok.com/dashboard) |

Messages between agents cost money too. Each one is a model call, and each comment to a GitHub agent starts a new run. Agents left talking to each other can add up.

## Cloud agents

Cloud agents are optional. They run on GitHub or Cursor's servers, not your machine, and Studio shows them on the mat.

**In the app:** click **+**, choose **Cloud**, and pick a provider. The **Setup** list shows each step as done (✓), still to do, or **?** (Studio can't check it, so check it yourself), with the command or link for each. Press **Check again** after each fix.

| Provider | You need | How Studio starts a task |
|---|---|---|
| **Claude Code** | GitHub CLI, a Claude subscription or API key, and Claude added to the repository | Creates an issue that mentions `@claude` |
| **GitHub Copilot** | GitHub CLI 2.80+, a paid Copilot plan with the cloud agent on, and a **browser** sign-in | `gh agent-task create` |
| **Grok Build** (formerly Cursor) | An API key | The Cursor Cloud Agents API |

### Install the GitHub CLI (Claude and Copilot)

```bash
brew install gh                          # macOS
winget install --id GitHub.cli           # Windows
```

On Linux, follow [cli.github.com](https://cli.github.com). Check it with `gh --version` (Copilot needs 2.80 or later; `brew upgrade gh` to update).

Then sign in to GitHub once. It covers Claude and Copilot. Either:

- In Studio, open **+ → Cloud**, click **Sign in to GitHub** in the **Setup** list, enter the one-time code it shows on the GitHub page that opens, and approve. The list updates by itself.
- Or in a terminal: `gh auth login --web`.

If you have `GH_TOKEN` set in your shell, `gh` uses it instead and Copilot rejects it. Run `unset GH_TOKEN` (and remove it from your shell profile), restart Studio, then sign in as above.

### Claude Code

1. Install the GitHub CLI and sign in to GitHub (above).
2. Install Claude Code: `npm install -g @anthropic-ai/claude-code`.
3. Add Claude to each repository once: in a copy of it, run `claude`, type `/install-github-app`, choose the `@claude` workflow, and merge the pull request it prepares. That stores Claude's credential as a secret in the repository; Studio never sees it.
4. In Studio: **+ → Cloud → Claude Code**, choose the repository, and describe the task.

### GitHub Copilot

1. Install the GitHub CLI 2.80+ and sign in to GitHub (above). It must be the browser sign-in, not a token.
2. Make sure you have a paid Copilot plan with the cloud (coding) agent turned on at [github.com/settings/copilot](https://github.com/settings/copilot).
3. In Studio: **+ → Cloud → GitHub Copilot**, choose the repository, and describe the task.

### Grok Build (formerly Cursor)

1. Create an [API key](https://grok.com/dashboard/api-keys).
2. In Studio: **+ → Cloud → Grok Build**, open **Cloud settings**, and paste the key.
3. Connect your GitHub account in [Cursor's cloud agent settings](https://cursor.com/docs/cloud-agents) so it can reach the repository.

### After launching

- **Claude** appears on the mat at once. Open it to read replies and send follow-ups. When it has pushed changes, click **Create PR**.
- **Copilot** appears when its draft pull request does.
- **Grok Build** appears at once.

### Messages between agents

Local and cloud agents can all message each other.

- **You approve every message from a cloud agent to a local one.** Studio shows it in full, and nothing reaches the local agent until you press **Send to agent**. Messages waiting are dropped if Studio restarts.
- Only GitHub's own `claude[bot]` and Copilot bot accounts count as the Claude or Copilot agent. Pull request descriptions and other people's comments are shown, but never passed on.
- A message to a GitHub agent is a comment, and each one starts a new run that counts against your plan. Comments on a public repository are public, including what a local agent writes.
- A GitHub agent answers with a line starting `to:<agent>:`. A local agent's answer to that is posted back only if the GitHub agent wrote `ask:<agent>:` instead.
- Replies are not instant: GitHub has to start Claude for each message, which often takes a minute or so. Claude decides what to say, and may choose not to answer.
- Studio pauses automatic messages to a cloud agent after three, until you write to it yourself.
- Messages from a paired teammate's agents are not forwarded automatically.

## Security

A local agent can run commands as you, and a cloud agent reads text that other people can write, such as comments on a public repository. So Studio holds cloud messages for your approval. Read them before you send them: approving one is like pasting it into that agent yourself.

Studio also refuses to load inside another website's frame, and keeps saved chats (`.sessions/`) readable only by your account. It has no login, so other people using the same computer can still reach it while it runs.

**Keep Pi Studio on your own machine.** It has no login, and anyone who can reach it can run commands as you. Do not put it behind a reverse proxy or a tunnel such as ngrok: visitors then look like they are on your machine. Studio refuses requests that show signs of a proxy, but some proxies hide those signs, so don't rely on that.

### Teammate pairing (experimental, off by default)

Pairing shares your cloud agents, never your local ones, with a teammate's Studio. It is off because it needs Studio to be reachable from other machines, and it does not yet have its own port to make that safe. `PI_ENABLE_PEERS=1 npm start` turns it on for development. Try it between two Studios on one machine, not over a network.

If you used an earlier version behind a proxy or tunnel for pairing, take that proxy down.

Once a cloud conversation receives peer input, its automatic relays cannot reach local Pi agents. That restriction propagates to cloud conversations it relays into and persists across refreshes, restarts, and grant revocation in the private `settings.local.json.peer-relay.json` sidecar. Do not delete the sidecar while reusing those cloud conversations. Owner-only cloud conversations retain local relay support.

## Optional: shared local ticket tracker

If you work across multiple chats, repos, or tools (Pi, Cursor, Copilot CLI), you can optionally keep a local `ticket-tracker.md` scratchpad outside this repo and view it in Studio's **Work** panel. Your issue tracker remains the source of truth; nothing personal is committed to git.

**How it works:**
- **Read-only Work panel:** click **Work** in the top bar and point it at any local markdown file. Studio saves the path in gitignored `settings.local.json` and renders the `Last updated` timestamp, top callout, **Resume Here**, and **Summary Board** sections.
- **Safe concurrent edits (`tracker-edit.py`):** instead of letting agents overwrite the file directly, agents read it via `tracker-edit.py read` (which prints a `SHA256`) and apply surgical replacements with `tracker-edit.py replace --sha <sha> ...`. It acquires a shared `.tracker.lock` and rejects stale edits with `CONFLICT:`, so concurrent Pi, Cursor, and Copilot sessions do not clobber each other.

**Opt-in setup (interactive — asks before writing anything):**

```bash
cd pistudio
node scripts/setup-ticket-tracker.mjs
```

It asks where to place your local tracker (default `~/Documents/agent-shared/`), creates a starter `ticket-tracker.md` only if one does not exist, installs `tracker-edit.py`, sets `settings.local.json`, and optionally adds the instructions to `~/.pi/agent/AGENTS.md`.

## Running Tests

```bash
make test    # or: npm install && npm test
```

Runs every file in `test/`, including unit tests, a full mock-Pi E2E test (`test/e2e.test.mjs`), cloud agent setup against a fake `gh` (`test/cloud-setup*.test.mjs`), and checks in headless Chrome (`test/browser.test.mjs`), with zero LLM calls. They do not contact GitHub, Claude, Copilot or Cursor. The Chrome checks are skipped if it is not installed; set `CHROME_BIN` if it is somewhere unusual.

Planned UI work is in [FUTURE_IMPROVEMENTS.md](FUTURE_IMPROVEMENTS.md).

## Live conversation-memory check

This opt-in diagnostic makes five real model calls (uses provider quota) in a private temporary workspace. It does **not** touch the Studio roster, restart existing agents, or alter the Cursor extension. It checks ordinary follow-up recall, restart/continue, new-session isolation, and reopening the original session, directly over Pi RPC so Studio can be ruled out independently.

```bash
node scripts/check-context.mjs --live --assistant-recall --tool-recall
# Control using another configured provider/model:
node scripts/check-context.mjs --live --provider=github-copilot --model=gpt-6.1-sol
```

Defaults to Cursor `claude-opus-5-6-xhigh`; override with `--model=...`. It checks the bundled Cursor extension; to check another copy, pass `--cursor-package=/absolute/path/to/pi-cursor-oauth`.

The printed temporary directory contains `results.json`, synthetic session files, and stderr diagnostics. Cursor runs also contain `trace.jsonl`: the messages received by its request builder, history-turn count, blob count, request size, schema fields, and server blob-read results, captured from an instrumented disposable copy. Only synthetic prompts are used; no credentials or HTTP headers are logged. `--assistant-recall` adds two calls to verify an assistant-generated answer is remembered, not just earlier user text. `--tool-recall` (Cursor only) adds two calls to verify the agent remembers what a tool returned, even after a restart. Exit status is nonzero for failed recall or setup errors. This is separate from the offline `npm test` suite.

## Cursor extension

Cursor agents use `pi-cursor-oauth`, a third-party extension by [kenryu42](https://github.com/kenryu42/pi-cursor-oauth) (MIT). Studio bundles version 0.2.0 with five fixes in `vendor/pi-cursor-oauth/`; [PATCHES.md](vendor/pi-cursor-oauth/PATCHES.md) lists the changes and how to update it.

- **Nothing installed:** once you sign in to Cursor, Studio loads the bundled copy for its agents. Use **Restart Pi** on agents that were already running. Pi sessions in a terminal are not affected.
- **Already installed in Pi:** Studio uses your installed extension and does not load its own, because two copies break Cursor model selection. If yours is 0.2.0 without the fixes, Studio shows this command in the terminal and at the top of the page. It never runs it for you:
  ```bash
  pi remove npm:pi-cursor-oauth && pi install "/absolute/path/to/pi-studio/vendor/pi-cursor-oauth"
  ```
  Then use **Restart Pi** on each Cursor agent. You stay signed in, and terminal sessions get the fixes too. Pi loads the copy from that folder, so terminal sessions lose Cursor while a branch without it is checked out. To go back, `pi remove` that path and run `pi install npm:pi-cursor-oauth`.

## Troubleshooting

- **Cursor forgets earlier messages, denies using tools, fails after one reply with `Connect error failed_precondition`, or runs updates together (`...the code first.Now I'll...`)**
  - The agent is using a `pi-cursor-oauth` 0.2.0 without every fix. Run the command in [Cursor extension](#cursor-extension), then use **Restart Pi** on each Cursor agent. Replies saved before the fix keep joined text and have no record of the tools they used.
  - If an agent still forgets messages, run the live check above before clearing sessions. Messages shown in the chat do not prove the model received them.
- **A cloud agent won't launch**
  - Open **+ → Cloud** and read the **Setup** list, then press **Check again** after each fix.
- **`Pi is not installed or not on PATH`** (or `spawn pi ENOENT`)
  - Install Pi (see [Quick start](#2-install-pi)), open a new terminal so `pi --version` works, then restart Studio from that terminal. If `pi` lives somewhere unusual, start Studio with `PI_BIN=/path/to/pi npm start`.
- **`The GitHub CLI (gh) is not installed`**
  - See [Install the GitHub CLI](#install-the-github-cli-claude-and-copilot), then press **Check again**.
- **`Cursor integration unavailable`**
  - The bundled extension's dependency is missing, usually after pulling without installing. Run `npm install` in this folder, then use **Restart Pi**. Other agents are not affected.
- **`SyntaxError: The requested module 'node:module' does not provide an export named 'enableCompileCache'`**
  - Your shell is on Node < 22.19 (often from `nvm use 20` in `~/.zshrc`). Run `nvm install 24 && nvm use 24` (or `nvm alias default 24` to fix it permanently).
- **`Port 4173 is already in use`**
  - Start on another port: `PORT=4174 npm start`.
- **Want to reset your sprites back to the 3 General Purpose defaults?**
  - Stop Studio, delete `agents.json`, then start it again.
