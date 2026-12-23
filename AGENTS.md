# Pi Studio project instructions

Pi Studio is an independent open-source visual multi-agent UI for Pi. It is not an official Pi add-on, so do not describe it as one in docs, UI text, or commits.

## Planned UI work

- `FUTURE_IMPROVEMENTS.md` lists planned UI improvements. Tick an item in the same commit that finishes it, and add new ideas there.

## Managing visual agents

- When asked to remove or kill a Pi Studio agent, use `DELETE /api/agents/:id` on the Studio server rather than killing its Pi subprocess directly. This stops the process, removes its persisted roster entry, and broadcasts the event that removes its UI icon.
- If the user explicitly wants to stop a process but retain the agent in the roster, preserve that distinction; a stopped agent may still have a visible icon.
- Add agents through Studio's `POST /api/agents` endpoint so they are registered in the roster and receive an icon in the UI. A standalone Pi terminal process is not automatically registered with Studio.
- Agent processes receive the Studio server URL in `PI_MESH_URL`. Verify target agent IDs before removing agents, and do not remove the current agent unless explicitly requested.
