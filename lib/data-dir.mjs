import os from "node:os";
import path from "node:path";

/** True when npm installed this copy (`npx` or `npm install -g`), rather than it being cloned or unzipped. */
export const isPackageInstall = (codeDir) => path.resolve(codeDir).split(path.sep).includes("node_modules");

/**
 * Where agents, settings and chats are saved. A clone keeps them beside the code. An installed copy
 * cannot: npm replaces that folder on every update, so they go in the user's home folder.
 */
export const dataDir = (codeDir, home = os.homedir()) => (isPackageInstall(codeDir) ? path.join(home, ".pistudio") : codeDir);
