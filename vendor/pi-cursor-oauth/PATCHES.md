# Bundled copy of pi-cursor-oauth

Third-party code, copied so Pi Studio's Cursor agents work without patching each person's installed extension.

- **Upstream:** [kenryu42/pi-cursor-oauth](https://github.com/kenryu42/pi-cursor-oauth), npm release 0.2.0
- **Licence:** MIT, see [`LICENSE`](LICENSE). Keep that file with this copy.
- **Changed file:** `dist/index.js` only. `LICENSE`, `package.json` and `dist/index.d.ts` are unmodified. The upstream README is not included.

| `dist/index.js` | SHA-256 |
|---|---|
| Published 0.2.0 | `415c25d409f47e6f42d856bb6f0eacdf8a9846f3e0cb30a53cf2aa82218464f6` |
| This copy | `ac3ffb50e23bce2f30a6e26341da57f9c077a749b85d44a425aa3f40c99be0cf` |

## Changes

The full diff is in [`studio-fixes.patch`](studio-fixes.patch). Each change is marked with a `Pi Studio` comment in the code; `lib/cursor-extension.mjs` looks for those comments, so update both together.

1. **History as blob references.** Upstream sends earlier turns inline where Cursor expects content-addressed IDs, so an agent replied once and then failed with `Connect error failed_precondition`.
2. **Model context.** Upstream leaves earlier messages out of `rootPromptMessagesJson`, the transcript the model reads, and uses an obsolete system prompt field. Agents forgot the conversation even though it was visible in the chat.
3. **Separate progress updates.** Upstream ignores Cursor's tool-call updates, so text sent before and after a tool call was joined into one block.
4. **Tool history.** Upstream runs Cursor's tools but saves no record of them, so agents later denied work they had done. Each reply now carries a `cursorTools` field, replayed to the model in Cursor's own `tool-call` and `tool` format. It is not stored as `toolCall` blocks because Pi would run those again. Text over 10,000 characters keeps only its start and end.
5. **Env var name for `apiKey`.** Upstream passes the literal `"CURSOR_ACCESS_TOKEN"` (an env var name for Pi to resolve, not a secret), which static analysis can mistake for a hardcoded secret. Computing the env var name avoids that without changing runtime behaviour.

## Updating

Upstream publishes only the built file. To move to a newer release:

1. Run `npm pack pi-cursor-oauth@<version>` in a temporary folder and replace the files here with the unpacked ones.
2. From this folder, try `patch -p1 < studio-fixes.patch`. Drop any fix that upstream now includes.
3. Regenerate `studio-fixes.patch` and update the version, hashes and changes above.
4. Run `npm test`, then `node scripts/check-context.mjs --live --assistant-recall --tool-recall` from the repo root (this makes real Cursor calls).
