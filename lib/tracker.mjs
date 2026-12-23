import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function expandUserPath(rawPath) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return "";
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2));
  return trimmed;
}

export function loadTrackerSettings(settingsFile) {
  try {
    if (!fs.existsSync(settingsFile)) return { trackerPath: "" };
    const data = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    return {
      trackerPath: typeof data?.trackerPath === "string" ? data.trackerPath.trim() : "",
    };
  } catch {
    return { trackerPath: "" };
  }
}

export function saveTrackerSettings(settingsFile, settings) {
  const trackerPath = typeof settings?.trackerPath === "string" ? settings.trackerPath.trim() : "";
  const dir = path.dirname(settingsFile);
  fs.mkdirSync(dir, { recursive: true });
  let existing = {};
  try {
    if (fs.existsSync(settingsFile)) {
      const parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed;
    }
  } catch {}
  const next = { ...existing, trackerPath };
  const tmp = `${settingsFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, settingsFile);
  return { trackerPath };
}

export function parseTrackerMarkdown(raw) {
  const text = String(raw || "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");

  let title = "";
  let lastUpdated = "";
  const preambleLines = [];
  const sections = [];
  let current = null;

  for (const line of lines) {
    const h2 = line.match(/^##\s+(.+?)\s*$/);
    if (h2) {
      if (current) sections.push(current);
      current = { heading: h2[1], lines: [] };
      continue;
    }
    if (current) {
      current.lines.push(line);
      continue;
    }
    if (!title) {
      const h1 = line.match(/^#\s+(.+?)\s*$/);
      if (h1) {
        title = h1[1];
        continue;
      }
    }
    if (!lastUpdated) {
      const lu = line.match(/^\*\*Last updated:\*\*\s*(.+?)\s*$/i);
      if (lu) {
        lastUpdated = lu[1];
        continue;
      }
    }
    preambleLines.push(line);
  }
  if (current) sections.push(current);

  const cleanBody = (arr) => arr.join("\n").replace(/^\s*(?:---+\s*\n)?/, "").replace(/\n\s*---+\s*$/, "").trim();
  const calloutLines = preambleLines.filter((l) => /^\s*>/.test(l));
  const callout = calloutLines.join("\n").trim();

  const normalizedSections = sections.map((s) => ({
    heading: s.heading,
    body: cleanBody(s.lines),
  }));

  const resumeHere = normalizedSections.find((s) => /^resume here\b/i.test(s.heading)) || null;
  const summaryBoard = normalizedSections.find((s) => /^summary board\b/i.test(s.heading)) || null;

  return {
    title: title || "Work Tracker",
    lastUpdated,
    callout,
    resumeHere,
    summaryBoard,
    sections: normalizedSections,
  };
}

function allowedTrackerRoots() {
  const roots = [path.resolve(os.homedir()), path.resolve(os.tmpdir())];
  try {
    roots.push(fs.realpathSync(os.tmpdir()));
  } catch {}
  return [...new Set(roots)];
}

export function resolveSafeTrackerPath(rawPath) {
  const configuredPath = String(rawPath || "").trim();
  if (!configuredPath) return { configuredPath: "", resolvedPath: "", error: null };
  if (configuredPath.includes("\0")) {
    return { configuredPath, resolvedPath: "", error: "Invalid tracker path." };
  }
  const resolvedPath = path.resolve(expandUserPath(configuredPath));
  if (path.extname(resolvedPath).toLowerCase() !== ".md") {
    return { configuredPath, resolvedPath, error: "Tracker file must be a .md markdown file." };
  }
  const withinAllowedRoot = allowedTrackerRoots().some(
    (root) => resolvedPath.startsWith(root + path.sep)
  );
  if (!withinAllowedRoot) {
    return { configuredPath, resolvedPath, error: "Tracker file must be inside your home directory." };
  }
  return { configuredPath, resolvedPath, error: null };
}

export function readTrackerFile(rawPath) {
  const { configuredPath, resolvedPath, error } = resolveSafeTrackerPath(rawPath);
  if (!configuredPath) {
    return { configured: false, path: "", exists: false };
  }
  if (error) {
    return {
      configured: true,
      path: configuredPath,
      resolvedPath,
      exists: false,
      error,
    };
  }
  try {
    const stat = fs.statSync(resolvedPath);
    if (!stat.isFile()) {
      return {
        configured: true,
        path: configuredPath,
        resolvedPath,
        exists: false,
        error: "Path is not a regular file.",
      };
    }
    const content = fs.readFileSync(resolvedPath, "utf8");
    const parsed = parseTrackerMarkdown(content);
    return {
      configured: true,
      path: configuredPath,
      resolvedPath,
      exists: true,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      parsed,
      fallbackMarkdown: !parsed.resumeHere && !parsed.summaryBoard ? content : "",
    };
  } catch (err) {
    return {
      configured: true,
      path: configuredPath,
      resolvedPath,
      exists: false,
      error: err?.code === "ENOENT" ? "Tracker file not found." : err instanceof Error ? err.message : String(err),
    };
  }
}
