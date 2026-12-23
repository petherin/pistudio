![Pi Studio logo: a smiling yellow pi sticker on a green cutting mat, next to fox, robot and wizard agent stickers](docs/banner.svg)

# Pi Studio

> [!NOTE]
> **Not an official Pi add-on.** Pi Studio is an independent open-source project and is not made, endorsed, or supported by the Pi team. "Pi Studio" is only our working name for it.

Visual multi-agent UI backed by real `pi --mode rpc` subprocesses.

![Pi Studio walkthrough: adding two agents called Scout and Reviewer on different models, asking Scout about a bug, Scout messaging Reviewer for a second opinion, answering Scout's question, then the slash commands, the Work panel and the light theme](docs/demo.gif)

*The app and the messages between agents are real. The agents' replies and the Work panel's tickets are made up for the recording. After changing the UI, re-record with `node scripts/record-demo.mjs` (needs Google Chrome and Docker).*

## Quick start

Pi Studio runs **in Docker** or **directly on your machine**. Pick one:

| | Docker | On your machine |
|---|---|---|
| You need | Docker with Compose | Node.js and the Pi CLI |
| Install Pi yourself? | No, it is in the image | **Yes**, before starting Studio |
| Start it | `make docker` | `make run` |
| Agents work in | `./workspace`, or the folder you mount | any folder on your machine |

Get the code first:

```bash
git clone https://github.com/petherin/pistudio.git
cd pistudio
```

Either way, open **http://127.0.0.1:4173** once it is running. `make` on its own lists all the targets.

## Option 1: Run in Docker

Node and Pi are inside the image, so you do not need to install either.

```bash
make docker                          # build, start and print the address
make login                           # sign local agents in to GitHub Copilot
make gh-login                        # sign in to GitHub for cloud agents
make login-key PROVIDER=anthropic    # or save an API key
make logs                            # follow the server's messages
make stop                            # stop; saved data is kept
```

**Anthropic or OpenAI API key:** you can also paste it in Studio under **Providers → API key**, with no terminal needed.

Use **Restart Pi** on any agent that was running before you signed in.

Without `make`, use `docker compose up -d --build`, `docker compose logs -f studio`, `docker compose down`, and `docker compose exec studio pi auth login <provider> --no-browser` (or `--api-key`). `make gh-login` is `docker compose exec studio gh auth login --web`.

- **Your code:** agents work in `/workspace`, which is `./workspace` on your machine. To use another folder: `make docker WORKSPACE=/path/to/project`.
- **Other sign-ins:** for Cursor, use **Providers → cursor → Sign in** and follow the link in the log. You can also set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` in a `.env` file.
- **Cloud agents:** run `make gh-login`, or add keys to a `.env` file. See [Cloud agents](#cloud-agents).
- **Saved data:** agents, chats and sign-ins are kept in the `studio-data` volume. `docker compose down` keeps it; `docker compose down -v` deletes it.
- **Another port:** `make docker STUDIO_PORT=4174`.
- **Linux:** the container runs as user ID 1000, which needs write access to your workspace folder.
- **Safety:** keep the port bound to `127.0.0.1`. Anyone who can reach Studio can run commands in the container and the mounted folder.

## Option 2: Run on your machine

### Prerequisites

**You must install Pi yourself.** Studio starts each agent with your `pi` command, and `npm install` does not include it.

- **Node.js `>= 22.19`** (required by Pi 1.10+; `.nvmrc` is set to `24`)
  ```bash
  # Check your version
  node --version

  # If you use nvm and are on Node 20 or older:
  nvm install 24 && nvm use 24
  # Or inside this folder:
  nvm use
  ```
- **Pi CLI** installed and on `PATH`. To install it, then check it in a new terminal:
  ```bash
  curl -fsSL https://pi.dev/install.sh | sh
  pi --version
  ```
- At least one configured AI provider (an Anthropic or OpenAI API key under **Providers** in the UI, or e.g. `pi auth login github-copilot` in a terminal).
  - *Optional — Cursor models:* use **Providers → cursor → Sign in** in Pi Studio. The Cursor extension is bundled; see [Cursor extension](#cursor-extension) if you already installed `pi-cursor-oauth` yourself.

### Start it

```bash
make run    # or: npm install && npm start
```

## Features

- **Interactive pan/zoom canvas** — 16 built-in SVG character sprites + custom image upload, drag to arrange, two-finger scroll / drag empty space to pan, `Cmd/Ctrl + scroll` or pinch to zoom, Dark/Light theme toggle. The mat keeps every agent in frame until you pan or zoom.
- **Live agent states** — an idle agent is still; it moves and speaks only while waking up, thinking, running tools, messaging another agent, waiting on a dialog, finishing, or failing. Streaming replies appear in its speech bubble, and an agent that finishes while you are elsewhere shows **New reply** until you open it.
- **Questions wait for you** — when an agent asks for a decision, the question survives a page reload, shows in every open tab, and is counted in the tab title.
- **Full Pi controls per sprite** — click any sprite to open its resizable chat drawer:
  - Streaming Markdown replies with Copy buttons on code blocks & expandable tool-call chips
  - A live work log of the agent's thinking, progress updates, and tools, which folds away above the final reply when the turn ends
  - Model filter/switcher, thinking level, `/commands` & skills picker, direct `!ls` bash execution, image paste (`Cmd+V`), all in the composer
  - While an agent is working, `Enter` steers it and `Option+Enter` queues a follow-up
  - Persistent roster (`agents.json`) and per-sprite sessions (`.sessions/<id>/`) with **New session**, **Sessions and forks**, **Compact context**, and **Restart Pi** in the chat's `…` menu. If Pi stops, the chat keeps its history and offers **Restart**
  - **Edit agent** (in the same menu) to customize name, role, character/image, color, `cwd`, `--tools`, and system prompt
- **Agent-to-agent comms** — every sprite loads `extensions/agent-mesh.ts` (`list_agents` + `message_agent`). Click **Run demo** in the **Between agents** panel to watch two sprites talk to each other.
- **Optional Work panel** — read-only view of a local markdown ticket tracker (**Resume Here** + **Summary Board**), configured per machine in gitignored `settings.local.json`.
- **Optional Cloud agents** — launch Claude Code, GitHub Copilot or Grok Build agents from **+ → Cloud**, watch them on the mat, read their replies, open their pull requests and send follow-ups. See [Cloud agents](#cloud-agents).

## Cloud agents

Click **+**, choose **Cloud**, and pick a provider. The **Setup** list shows what is done and what is left, with the link or command for each step. **?** means Studio can't check that step, so check it yourself.

| Provider | What you need | How Studio starts a task |
|---|---|---|
| **Claude Code** | A Claude subscription or API key, GitHub sign-in, and Claude added to the repository | Creates an issue that mentions `@claude` |
| **GitHub Copilot** | A paid Copilot plan with the cloud agent on, GitHub CLI 2.80 or later, and a **browser** sign-in to GitHub | `gh agent-task create` |
| **Grok Build** (formerly Cursor) | An [API key](https://grok.com/dashboard/api-keys) pasted into **Cloud** settings, and your GitHub account connected there | The Cursor Cloud Agents API |

**Add Claude to a repository (once):** run `claude` in a copy of it on your machine, type `/install-github-app`, choose the `@claude` workflow, and merge the pull request it prepares. It stores Claude's own credential as a secret in that repository; Studio never sees it.

### Signing in to GitHub

One sign-in covers Claude and Copilot.

- **On your machine:** `gh auth login`.
- **In Docker, through the browser:** `make gh-login`, then follow the printed code and link. The sign-in is saved in the `studio-data` volume.
- **In Docker, with a token (Claude only):** add `GH_TOKEN=...` to `.env` and run `make docker`. Use a fine-grained token for your repository with Issues and Pull requests read and write, and Contents read-only.

`GH_TOKEN` takes priority over a browser sign-in, and Copilot rejects it. To use Copilot, delete that line, run `make docker`, then `make gh-login`.

A browser sign-in can generally reach every repository your account can, and agents inside the container can use it. A fine-grained token can be limited to one repository.

### After launching

- **Claude** appears on the mat at once. Open it to read replies and send follow-ups. When it has pushed changes, click **Create PR**.
- **Copilot** appears when its draft pull request does.
- **Grok Build** appears at once.

### Messages between agents

Local and cloud agents can all message each other.

- A message to a GitHub agent is a comment, and each one starts a new run that counts against your plan. Comments on a public repository are public, including what a local agent writes.
- A GitHub agent answers with a line starting `to:<agent>:`. A local agent's answer to that is posted back only if the GitHub agent wrote `ask:<agent>:` instead.
- Replies are not instant: GitHub has to start Claude for each message, which often takes a minute or so. Claude decides what to say, and may choose not to answer.
- Studio pauses automatic messages to a cloud agent after three, until you write to it yourself.
- Messages from a paired teammate's agents are not forwarded automatically.

## Peer pairing safety

Peer pairing exposes cloud sprites only. Use HTTPS for LAN/VPN peers (for example, a trusted TLS reverse proxy); plain HTTP is accepted only for loopback testing. Pairing URLs must be origins, not paths, and redirects are refused. Mutual pairing displays the reverse origin and requires the host to explicitly confirm it before any reverse connection is created. Confirm only an address you recognize and trust.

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

Runs every file in `test/`, including unit tests, a full mock-Pi E2E test (`test/e2e.test.mjs`), cloud agent setup against a fake `gh` (`test/cloud-setup*.test.mjs`), and checks in headless Chrome (`test/browser.test.mjs`), with zero LLM calls. They do not build the Docker image or contact GitHub, Claude, Copilot or Cursor. The Chrome checks are skipped if it is not installed; set `CHROME_BIN` if it is somewhere unusual.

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
- **`make gh-login` says `GH_TOKEN` is being used**
  - Delete the `GH_TOKEN` line from `.env`, run `make docker`, and try again.
- **`Cursor integration unavailable`**
  - The bundled extension's dependency is missing, usually after pulling without installing. Run `npm install` in this folder, then use **Restart Pi**. Other agents are not affected.
- **`SyntaxError: The requested module 'node:module' does not provide an export named 'enableCompileCache'`**
  - Your shell is on Node < 22.19 (often from `nvm use 20` in `~/.zshrc`). Run `nvm install 24 && nvm use 24` (or `nvm alias default 24` to fix it permanently).
- **`Port 4173 is already in use`**
  - Start on another port: `PORT=4174 npm start`.
- **Want to reset your sprites back to the 3 General Purpose defaults?**
  - Delete `agents.json` and restart `npm start`.
