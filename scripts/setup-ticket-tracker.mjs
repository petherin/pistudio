#!/usr/bin/env node
/**
 * Opt-in setup for a local cross-chat markdown ticket tracker.
 * Never writes anything unless the user explicitly consents.
 */

import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { expandUserPath } from "../lib/tracker.mjs";
import { setupTicketTracker } from "../lib/tracker-setup.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STUDIO_ROOT = path.resolve(__dirname, "..");
const SETTINGS_FILE = path.join(STUDIO_ROOT, "settings.local.json");
const PI_AGENTS_MD = path.join(os.homedir(), ".pi", "agent", "AGENTS.md");
const DEFAULT_DIR = path.join(os.homedir(), "Documents", "agent-shared");

async function main() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("Optional local ticket tracker setup for Pi Studio");
    console.log("-------------------------------------------------");
    console.log("Creates a local markdown scratchpad (outside this repo) that Pi agents can");
    console.log("read and safely update across sessions, and connects Pi Studio's Work panel.");
    console.log("Your issue tracker remains the source of truth. Nothing is committed to git.\n");

    const dirAnswer = (await rl.question(`Folder for your local tracker [${DEFAULT_DIR}]: `)).trim();
    const trackerDir = path.resolve(expandUserPath(dirAnswer || DEFAULT_DIR));
    const trackerFile = path.join(trackerDir, "ticket-tracker.md");
    const editScript = path.join(trackerDir, "tracker-edit.py");

    const agentsAnswer = (
      await rl.question(`Also add tracker instructions to ${PI_AGENTS_MD} so all Pi sessions use it? [y/N]: `)
    ).trim();
    const configurePiAgentsMd = /^y(es)?$/i.test(agentsAnswer);

    console.log("\nPlanned local changes:");
    console.log(`  1. ${trackerFile} (created only if missing; existing file is preserved)`);
    console.log(`  2. ${editScript} (clash-checked editor using .tracker.lock + SHA-256)`);
    console.log(`  3. ${SETTINGS_FILE} (gitignored; sets trackerPath for Studio's Work panel)`);
    if (configurePiAgentsMd) {
      console.log(`  4. ${PI_AGENTS_MD} (appends Ticket tracker instructions if not already present)`);
    }

    const confirm = (await rl.question("\nProceed with these local changes? [y/N]: ")).trim();
    if (!/^y(es)?$/i.test(confirm)) {
      console.log("Cancelled. No files were changed.");
      return;
    }

    const result = setupTicketTracker({
      trackerDir,
      settingsFile: SETTINGS_FILE,
      piAgentsMd: PI_AGENTS_MD,
      configurePiAgentsMd,
    });

    console.log("\nDone:");
    console.log(`  Tracker: ${result.trackerFile} (${result.createdTracker ? "created" : "kept existing"})`);
    console.log(`  Helper:  ${result.editScript}`);
    console.log(`  Studio:  ${SETTINGS_FILE}`);
    if (configurePiAgentsMd) {
      console.log(`  Pi rules: ${PI_AGENTS_MD} (${result.updatedPiAgentsMd ? "updated" : "already configured"})`);
    }
    console.log("\nRestart Pi Studio if it is running, then click Work in the top bar.");
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
