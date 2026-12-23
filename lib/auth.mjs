import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFile } from "node:child_process";

export function readAuthFile(authFilePath) {
  try {
    return JSON.parse(fs.readFileSync(authFilePath, "utf8"));
  } catch {
    return {};
  }
}

export function writeAuthFile(authFilePath, obj) {
  fs.mkdirSync(path.dirname(authFilePath), { recursive: true });
  const tmp = `${authFilePath}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, authFilePath);
}

export function resolveExtensionAuthStatus(provider, authObj) {
  const entry = authObj?.[provider];
  if (entry && (entry.access || entry.key || entry.apiKey)) {
    return { provider, status: "ready", source: "extension" };
  }
  return { provider, status: "not_ready", source: "extension" };
}

export function checkProviderAuth(provider, { piBin, spawnPath, authFilePath }) {
  return new Promise((resolve) => {
    execFile(
      piBin,
      ["auth", "check", "--provider", provider, "--json", "--no-refresh"],
      { timeout: 10000, env: { ...process.env, PATH: spawnPath } },
      (_err, stdout) => {
        try {
          const parsed = JSON.parse(stdout.trim());
          if (parsed.reason === "provider_not_found") {
            return resolve(resolveExtensionAuthStatus(provider, readAuthFile(authFilePath)));
          }
          resolve(parsed);
        } catch {
          resolve({ provider, status: "unknown" });
        }
      }
    );
  });
}

export function openBrowser(url) {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : ["xdg-open", [url]];
  const child = spawn(cmd, args, { stdio: "ignore" });
  // No opener, as in a container: the sign-in log still shows the link.
  child.on("error", () => {});
  child.unref();
}

export async function loginCursorOAuth(onLog) {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const uuid = crypto.randomUUID();
  const params = new URLSearchParams({ challenge, uuid, mode: "login", redirectTarget: "cli" });
  const loginUrl = `https://cursor.com/loginDeepControl?${params.toString()}`;
  onLog(`Approve Cursor login in your browser (polling automatically):\n${loginUrl}\n`);
  openBrowser(loginUrl);

  let delay = 1000;
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, delay));
    const res = await fetch(
      `https://api2.cursor.sh/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`
    );
    if (res.status === 404) {
      delay = Math.min(Math.round(delay * 1.2), 10000);
      continue;
    }
    if (!res.ok) throw new Error(`Cursor auth poll failed (${res.status})`);
    const data = await res.json();
    let expires = Date.now() + 3600 * 1000;
    try {
      const payload = JSON.parse(Buffer.from(data.accessToken.split(".")[1], "base64url").toString("utf8"));
      if (typeof payload.exp === "number") expires = payload.exp * 1000 - 300_000;
    } catch {}
    return { type: "oauth", access: data.accessToken, refresh: data.refreshToken, expires };
  }
  throw new Error("Cursor authentication timed out");
}
