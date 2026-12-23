# Future improvements

Ideas for the Pi Studio UI, most useful first within each section. Tick an item in the same commit that finishes it, and add anything new you notice.

Last sweep: 22 December 2026, from reading the UI code, the server, and Pi's RPC docs.

## Done

- [x] **Model picker in Add agent.** Choose from a searchable list instead of typing the provider and model ID.
- [x] **Text selection while streaming.** Selected text and clicks survive while a reply is still arriving.
- [x] **Cloud setup checklist.** Add agent shows what each cloud provider still needs.
- [x] **Sign in to GitHub from Studio.** The cloud Setup list has a button that runs the browser sign-in and shows the one-time code, and it spots a missing GitHub CLI.
- [x] **Stop, retries, compaction and forks tell the truth.** Stop returns queued messages to the message box, retries and compaction show as work in progress, and a fork shows the forked chat with its message ready to edit.
- [x] **Reused names ask first.** Add agent offers a new chat or the saved one when an earlier agent had the same name.
- [x] **Keyboard shortcuts.** `Esc` closes the chat, and `Ctrl` (Mac) or `Alt` with `1` to `9` opens an agent.
- [x] **Readable tool calls.** Edits show as diffs, and commands and file contents as plain text.
- [x] **Copy a whole reply.**
- [x] **Unsent text survives a refresh.** Attached images do not.
- [x] **Errors stand out.** They are red, stay for 15 seconds and can be dismissed.
- [x] **Clearer cloud setup.** One name per provider, copy buttons, named links, and an honest summary.
- [x] **Claude tasks on the mat at once.** Launched tasks show replies and a Create PR link without waiting for a pull request.
- [x] **Stop relay loops.** Automatic messages to a cloud agent pause after three.
- [x] **Read-only Work panel.** View a local markdown ticket tracker's "Resume Here" and "Summary Board" sections inside Studio, with the file path stored in gitignored `settings.local.json`.
- [x] **Phase 1 — Local-only cloud agent sprites.** Show GitHub Copilot Coding Agent PRs (via local `gh` CLI) and Cursor Cloud Agents (via Cursor's Cloud Agents API) on the mat alongside local Pi agents, with status, PR/Cursor links, conversation history, and follow-up replies.

## Fix first: the UI is misleading here

- [ ] **Thinking levels are incomplete.** `xhigh` and `max` are missing, and every model gets the same list. Ask Pi with `get_available_thinking_levels`.
- [ ] **Cursor agents cannot start a conversation with another agent.** The Cursor extension does not pass on Pi's added tools, so they never see `list_agents` or `message_agent`. The help dialog says every agent has them.

## Everyday use

- [ ] **Readable session titles.** Use the first message instead of only the date and size.
- [ ] **Context meter.** Show how full the context is, and warn when it is time to compact.
- [ ] **Drag images into the message box.** Only paste and the file picker work.
- [ ] **Show sent images in the chat.** They appear only as `[+1 image(s)]`.
- [ ] **Background alerts.** Notify when an agent finishes or needs an answer while the tab is hidden. The tab title counts questions but not new replies.

## Polish

- [ ] **Remember the chat width and the last open agent.** Only the theme is saved.
- [ ] **Suggest folders.** Offer the folders other agents use. Add agent already checks the path exists; Edit agent does not.
- [ ] **Duplicate an agent.** Copy its instructions, model, and tools.
- [ ] **Announce new replies to screen readers.** The message list is not a live region.
- [ ] **Syntax highlighting in code blocks.**
- [ ] **Keep the "Between agents" log after a restart.** It is only held in memory.

## Cloud agents & multi-user collaboration

- [x] **Harden peer collaboration review boundaries.** Require HTTPS off loopback, explicitly confirm reverse connection origins, preserve private settings permissions, persist and propagate peer-origin relay restrictions, and apply recency filtering to draft PRs.
- [x] **Pairing off by default, and local-only checks.** `PI_ENABLE_PEERS=1` turns pairing on. Studio refuses requests that arrive through a proxy or under another host name.
- [ ] **Make pairing safe to turn on.** Serve it from its own port with only the pairing routes, limit pairing requests, and default to view-only and one-way.
- [ ] **Owner-approved relay reset.** Offer a fresh cloud conversation plus explicit owner approval to remove peer-origin relay restrictions safely; never clear them just because a grant is revoked.

- [ ] **Phase 2 — Team-wide visibility.** Shared read-only "Team Mat" backed by GitHub PRs/issues and cloud agent APIs so colleagues can see active humans, cloud agents, and PRs on one canvas.
- [ ] **Phase 3 — Live human + agent collaborative rooms.** Hosted hub with SSO/per-user auth, multi-human chat, and explicit owner approval before a remote teammate's message can trigger edits or shell tools on a local agent.
