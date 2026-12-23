# Future improvements

Ideas for the Pi Studio UI, most useful first within each section. Tick an item in the same commit that finishes it, and add anything new you notice.

Last sweep: 22 December 2026, from reading the UI code, the server, and Pi's RPC docs.

## Done

- [x] **Model picker in Add agent.** Choose from a searchable list instead of typing the provider and model ID.
- [x] **Text selection while streaming.** Selected text and clicks survive while a reply is still arriving.
- [x] **Cloud setup checklist.** Add agent shows what each cloud provider still needs.
- [x] **Sign in to GitHub from Studio.** The cloud Setup list has a button that runs the browser sign-in and shows the one-time code, and it spots a missing GitHub CLI.
- [x] **Claude tasks on the mat at once.** Launched tasks show replies and a Create PR link without waiting for a pull request.
- [x] **Stop relay loops.** Automatic messages to a cloud agent pause after three.
- [x] **Read-only Work panel.** View a local markdown ticket tracker's "Resume Here" and "Summary Board" sections inside Studio, with the file path stored in gitignored `settings.local.json`.
- [x] **Phase 1 — Local-only cloud agent sprites.** Show GitHub Copilot Coding Agent PRs (via local `gh` CLI) and Cursor Cloud Agents (via Cursor's Cloud Agents API) on the mat alongside local Pi agents, with status, PR/Cursor links, conversation history, and follow-up replies.

## Fix first: the UI is misleading here

- [ ] **Forked chats still show the old conversation.** Pi moves to the new session, but Studio keeps the old messages on screen. Pi also returns the text of the message you forked from, which should go into the message box to edit.
- [ ] **Stop does not cancel queued messages.** Pi carries on with anything still queued after an abort. Send `clear_queue` first and put the returned text back in the message box.
- [ ] **Automatic retries look like failures.** Studio ignores `auto_retry_start` and `auto_retry_end`, so it shows an error while Pi is about to try again.
- [ ] **Compaction is invisible.** Studio ignores `compaction_start` and `compaction_end`, so the agent looks idle or stuck while Pi summarises.
- [ ] **Thinking levels are incomplete.** `xhigh` and `max` are missing, and every model gets the same list. Ask Pi with `get_available_thinking_levels`.
- [ ] **Reusing a removed agent's name reopens its old conversation.** Saved sessions are found by name, so the new agent silently continues them. Say so in Add agent and offer a fresh start.
- [ ] **Cursor agents cannot start a conversation with another agent.** The Cursor extension does not pass on Pi's added tools, so they never see `list_agents` or `message_agent`. The help dialog says every agent has them.

## Everyday use

- [ ] **Keyboard shortcuts.** `Esc` closes the chat and `⌘1` to `⌘9` switch agents.
- [ ] **Show edits as diffs and commands as plain text.** Expanded tools show their input as raw JSON, which is hard to read for multi-line edits and scripts.
- [ ] **Copy a whole reply.** Only code blocks have a copy button.
- [ ] **Readable session titles.** Use the first message instead of only the date and size.
- [ ] **Context meter.** Show how full the context is, and warn when it is time to compact.
- [ ] **Drag images into the message box.** Only paste and the file picker work.
- [ ] **Show sent images in the chat.** They appear only as `[+1 image(s)]`.
- [ ] **Background alerts.** Notify when an agent finishes or needs an answer while the tab is hidden. The tab title counts questions but not new replies.
- [ ] **Keep unsent messages after a refresh.** Drafts are kept for each agent, but only in memory.

## Polish

- [ ] **Remember the chat width and the last open agent.** Only the theme is saved.
- [ ] **Make errors stand out.** They use the same pop-up as everything else and vanish after 4.5 seconds.
- [ ] **Suggest folders.** Offer the folders other agents use, and check the path before starting Pi.
- [ ] **Duplicate an agent.** Copy its instructions, model, and tools.
- [ ] **Announce new replies to screen readers.** The message list is not a live region.
- [ ] **Syntax highlighting in code blocks.**
- [ ] **Keep the "Between agents" log after a restart.** It is only held in memory.

## Cloud agents & multi-user collaboration

- [x] **Harden peer collaboration review boundaries.** Require HTTPS off loopback, explicitly confirm reverse connection origins, preserve private settings permissions, persist and propagate peer-origin relay restrictions, and apply recency filtering to draft PRs.
- [ ] **Owner-approved relay reset.** Offer a fresh cloud conversation plus explicit owner approval to remove peer-origin relay restrictions safely; never clear them just because a grant is revoked.

- [ ] **Phase 2 — Team-wide visibility.** Shared read-only "Team Mat" backed by GitHub PRs/issues and cloud agent APIs so colleagues can see active humans, cloud agents, and PRs on one canvas.
- [ ] **Phase 3 — Live human + agent collaborative rooms.** Hosted hub with SSO/per-user auth, multi-human chat, and explicit owner approval before a remote teammate's message can trigger edits or shell tools on a local agent.
