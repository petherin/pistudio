import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { isPackageInstall } from "./data-dir.mjs";

const NAME = "pi-cursor-oauth";
const STUDIO_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const BUNDLED_CURSOR_PACKAGE = path.join(STUDIO_DIR, "vendor", NAME);
export const BUNDLED_CURSOR_ENTRY = path.join(BUNDLED_CURSOR_PACKAGE, "dist", "index.js");

// One comment from each fix listed in vendor/pi-cursor-oauth/PATCHES.md.
const FIX_MARKERS = [
  "// Pi Studio compatibility fix: history fields contain blob IDs, not inline protobufs.",
  "// Pi Studio: replay model history through root prompt JSON blobs.",
  "// Pi Studio: a tool call ends the current text block.",
  "// Pi Studio: save tool activity with the reply so later turns know what the agent did.",
];

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Resolve one Pi settings entry to the Cursor extension, or null when it is something else. */
function matchCursorSource(source, baseDir) {
  if (/^npm:/.test(source)) {
    return /^npm:pi-cursor-oauth(@|$)/.test(source)
      ? { removeAs: `npm:${NAME}`, dir: path.join(baseDir, "npm", "node_modules", NAME) }
      : null;
  }
  if (/^(git:|ssh:|https?:)/.test(source)) {
    return /\/pi-cursor-oauth(\.git)?(@|$)/.test(source) ? { removeAs: source, dir: null } : null;
  }
  if (/^[-!]/.test(source)) return null;
  const dir = path.resolve(baseDir, source.replace(/^\+/, "").replace(/^~(?=\/|$)/, os.homedir()));
  return readJson(path.join(dir, "package.json"))?.name === NAME || dir.split(path.sep).includes(NAME)
    ? { removeAs: `"${dir}"`, dir }
    : null;
}

/** The Cursor extension Pi would load by itself for an agent in `cwd`, or null. */
export function findInstalledCursorExtension(agentDir, cwd) {
  for (const [scope, baseDir] of [["user", agentDir], ["project", path.join(cwd, ".pi")]]) {
    const settings = readJson(path.join(baseDir, "settings.json"));
    for (const entry of [settings?.packages, settings?.extensions].flatMap((list) => (Array.isArray(list) ? list : []))) {
      const source = typeof entry === "string" ? entry : entry?.source;
      // An empty filter means the package is configured but its extension is switched off.
      if (typeof source !== "string" || (Array.isArray(entry.extensions) && entry.extensions.length === 0)) continue;
      const match = matchCursorSource(source, baseDir);
      if (match) return { scope, ...match };
    }
  }
  return null;
}

function bundledDependenciesInstalled() {
  try {
    createRequire(BUNDLED_CURSOR_ENTRY).resolve("@bufbuild/protobuf");
    return true;
  } catch {
    return false;
  }
}

/**
 * Path to pass to `pi -e`, or null when Studio must not load its copy.
 *
 * Loading a second copy breaks Cursor: Pi renames both `/cursor-sync-models` commands, and whichever
 * copy syncs last takes over the provider. Pi also exits if an `-e` extension cannot load, which would
 * stop every agent, so a missing dependency disables Cursor instead.
 */
export function bundledCursorExtension(agentDir, cwd) {
  return !findInstalledCursorExtension(agentDir, cwd) && bundledDependenciesInstalled() ? BUNDLED_CURSOR_ENTRY : null;
}

/** What a Cursor agent's owner needs to do, as `{ message, command }`, or null when all is well. */
export function cursorSetupNotice(agentDir, cwd) {
  const installed = findInstalledCursorExtension(agentDir, cwd);
  if (!installed) {
    return bundledDependenciesInstalled() ? null : {
      message: "Cursor agents need a package that is not installed yet. Run this command, then use Restart Pi on each Cursor agent.",
      command: `npm install --prefix "${path.resolve(STUDIO_DIR)}"`,
    };
  }
  if (installed.scope !== "user" || !installed.dir) return null;
  if (readJson(path.join(installed.dir, "package.json"))?.version !== "0.2.0") return null;
  let source;
  try {
    source = fs.readFileSync(path.join(installed.dir, "dist", "index.js"), "utf8");
  } catch {
    return null;
  }
  if (FIX_MARKERS.every((marker) => source.includes(marker))) return null;
  return {
    message: "Your installed Cursor extension is missing fixes, so Cursor agents can forget earlier messages, deny using tools, or run updates together. This command switches all your Pi sessions to Studio's fixed copy and keeps you signed in. Then use Restart Pi on each Cursor agent.",
    // An installed copy's folder moves on update, so Pi must not point into it. Studio loads its own copy anyway.
    command: isPackageInstall(STUDIO_DIR) ? `pi remove ${installed.removeAs}` : `pi remove ${installed.removeAs} && pi install "${path.resolve(BUNDLED_CURSOR_PACKAGE)}"`,
  };
}
