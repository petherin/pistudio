import fs from "node:fs";
import path from "node:path";
import { expandUserPath, saveTrackerSettings } from "./tracker.mjs";

export const TRACKER_EDIT_PY = `#!/usr/bin/env python3
"""Safe, clash-checked editor for a local shared ticket tracker.

Uses a lock file (.tracker.lock) and SHA-256 clash check so concurrent Pi,
Cursor, and Copilot CLI sessions do not overwrite each other's updates.

Usage:
  tracker-edit.py read
  tracker-edit.py sha
  tracker-edit.py replace --sha <sha256> --old <text> --new <text> [--bump-updated]
  tracker-edit.py replace --sha <sha256> --json [--bump-updated] < edits.json
"""

import argparse
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sys

DEFAULT_SHARED = Path(__file__).resolve().parent
SHARED = Path(os.environ.get("TRACKER_SHARED_DIR", str(DEFAULT_SHARED))).resolve()
TRACKER = SHARED / "ticket-tracker.md"
LOCK = SHARED / ".tracker.lock"
LAST_UPDATED_RE = re.compile(r"^\\*\\*Last updated:\\*\\*.*$", re.M)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def cmd_sha() -> int:
    if not TRACKER.exists():
        sys.stderr.write(f"ERROR: tracker not found at {TRACKER}\\n")
        return 1
    print(sha256_bytes(TRACKER.read_bytes()))
    return 0


def cmd_read() -> int:
    if not TRACKER.exists():
        sys.stderr.write(f"ERROR: tracker not found at {TRACKER}\\n")
        return 1
    SHARED.mkdir(parents=True, exist_ok=True)
    with open(LOCK, "a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_SH)
        raw = TRACKER.read_bytes()
    sha = sha256_bytes(raw)
    text = raw.decode("utf-8")
    sys.stdout.write(f"SHA256: {sha}\\n---\\n{text}")
    if text and not text.endswith("\\n"):
        sys.stdout.write("\\n")
    return 0


def parse_edits(args: argparse.Namespace) -> list[tuple[str, str]]:
    if args.json:
        try:
            payload = json.load(sys.stdin)
        except ValueError as exc:
            raise ValueError(f"Invalid JSON on stdin: {exc}") from exc
        if isinstance(payload, dict) and "edits" in payload:
            raw_edits = payload["edits"]
        elif isinstance(payload, dict) and "old" in payload and "new" in payload:
            raw_edits = [payload]
        else:
            raise ValueError('JSON must be {"old": "...", "new": "..."} or {"edits": [{"old": "...", "new": "..."}]}')
        if not isinstance(raw_edits, list) or not raw_edits:
            raise ValueError("JSON edits list must be non-empty")
        edits: list[tuple[str, str]] = []
        for idx, item in enumerate(raw_edits):
            if not isinstance(item, dict) or not isinstance(item.get("old"), str) or not isinstance(item.get("new"), str):
                raise ValueError(f"Edit #{idx + 1} must have string 'old' and 'new' fields")
            edits.append((item["old"], item["new"]))
        return edits

    if args.old is None or args.new is None:
        raise ValueError("Provide either --json on stdin or both --old and --new")
    return [(args.old, args.new)]


def cmd_replace(args: argparse.Namespace) -> int:
    expected_sha = args.sha.strip().lower()
    if not re.fullmatch(r"[0-9a-f]{64}", expected_sha):
        sys.stderr.write("ERROR: --sha must be a 64-character hex SHA-256 from 'tracker-edit.py read'\\n")
        return 2

    try:
        edits = parse_edits(args)
    except ValueError as exc:
        sys.stderr.write(f"ERROR: {exc}\\n")
        return 2

    for idx, (old, _new) in enumerate(edits):
        if not old:
            sys.stderr.write(f"ERROR: edit #{idx + 1} has empty 'old' text\\n")
            return 2

    if not TRACKER.exists():
        sys.stderr.write(f"ERROR: tracker not found at {TRACKER}\\n")
        return 1

    SHARED.mkdir(parents=True, exist_ok=True)
    with open(LOCK, "a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        raw = TRACKER.read_bytes()
        current_sha = sha256_bytes(raw)
        if current_sha != expected_sha:
            sys.stderr.write(
                "CONFLICT: ticket-tracker.md changed since you last read it "
                f"(expected {expected_sha}, current {current_sha}). "
                "Re-read with 'tracker-edit.py read', keep the concurrent changes, and retry.\\n"
            )
            return 3

        text = raw.decode("utf-8")
        for idx, (old, new) in enumerate(edits):
            count = text.count(old)
            if count == 0:
                sys.stderr.write(f"ERROR: edit #{idx + 1} 'old' text not found in ticket-tracker.md\\n")
                return 4
            if count > 1:
                sys.stderr.write(
                    f"ERROR: edit #{idx + 1} 'old' text matched {count} times; provide more surrounding context\\n"
                )
                return 4
            text = text.replace(old, new, 1)

        if args.bump_updated:
            stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
            updated_line = f"**Last updated:** {stamp}"
            if LAST_UPDATED_RE.search(text):
                text = LAST_UPDATED_RE.sub(updated_line, text, count=1)

        if not text.strip():
            sys.stderr.write("ERROR: refusing to write an empty tracker\\n")
            return 4

        new_bytes = text.encode("utf-8")
        tmp = SHARED / f".ticket-tracker.tmp.{os.getpid()}"
        tmp.write_bytes(new_bytes)
        os.replace(tmp, TRACKER)
        new_sha = sha256_bytes(new_bytes)

    print(f"OK: updated ticket-tracker.md (new SHA256: {new_sha})")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Safe, clash-checked editor for ticket-tracker.md")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("read", help="Print current SHA256 and tracker contents")
    sub.add_parser("sha", help="Print current SHA256 only")

    rep = sub.add_parser("replace", help="Apply exact surgical replacement(s) if SHA matches")
    rep.add_argument("--sha", required=True, help="Expected SHA-256 from 'tracker-edit.py read'")
    rep.add_argument("--old", help="Exact text to replace (must match once)")
    rep.add_argument("--new", help="Replacement text")
    rep.add_argument("--json", action="store_true", help="Read JSON edit(s) from stdin")
    rep.add_argument("--bump-updated", action="store_true", help="Update the '**Last updated:**' UTC timestamp")

    args = parser.parse_args()
    if args.cmd == "read":
        return cmd_read()
    if args.cmd == "sha":
        return cmd_sha()
    if args.cmd == "replace":
        return cmd_replace(args)
    return 2


if __name__ == "__main__":
    sys.exit(main())
`;

export function buildStarterTracker(now = new Date()) {
  const stamp = now.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  return `# Active Ticket Tracker

**Last updated:** ${stamp}

> Local, cross-chat working tracker for active tickets. Your issue tracker remains the source of truth; this file tracks open PRs, worktrees, verification checkpoints, and exact next actions. Never store secrets or tokens here.

---

## Resume Here

1. Add your current priority or next action here.

---

## Summary Board

| Ticket | Status | Current State | Next Action | Next Milestone / Timer |
| --- | --- | --- | --- | --- |
| Example-1 | \`In Progress\` | Initial setup | Replace with your active tickets | — |

---

## Active Tickets — Detailed State

### Example-1 — Short summary

- **Notes:** Add PR links, branches, or verification checkpoints here.
`;
}

export function buildPiAgentsSnippet(trackerFile, editScript) {
  return `## Ticket tracker

- The user's cross-chat, cross-repo ticket tracker is at \`${trackerFile}\` (shared across Cursor, GitHub Copilot CLI, and Pi).
- When starting work on a ticket, or when asked about status, next steps, open PRs, or open tickets, read that file first.
- Update the tracker whenever a meaningful milestone happens: PR opened/approved/merged, rollout or soak check completed, issue status changed, new blocker/decision reached, or a ticket finished.
- **Concurrent-write protection (\`tracker-edit.py\`):**
  - Never overwrite \`ticket-tracker.md\` with a full-file write tool, shell redirection, or \`sed -i\`.
  - Always read it via \`${editScript} read\` (which prints \`SHA256: <sha>\` at the top), then apply surgical replacements using:
    - \`${editScript} replace --sha <sha> --old "..." --new "..." --bump-updated\`
    - or for multi-line / multiple edits: \`${editScript} replace --sha <sha> --json --bump-updated <<'EOF'\` with \`{"edits": [{"old": "...", "new": "..."}]}\`.
  - Do not issue parallel edits to \`ticket-tracker.md\`.
  - If \`tracker-edit.py\` exits with \`CONFLICT:\` because another session updated the file since your last read, re-read with \`tracker-edit.py read\`, preserve the concurrent changes, and retry.
- Keep entries concise and factual; never store secrets, tokens, or credentials in the file.
- Your issue tracker remains the source of truth — \`ticket-tracker.md\` is the live working scratchpad across chats.
`;
}

export function setupTicketTracker({
  trackerDir,
  settingsFile,
  piAgentsMd,
  configurePiAgentsMd = false,
  now = new Date(),
}) {
  const dir = path.resolve(expandUserPath(trackerDir));
  const trackerFile = path.join(dir, "ticket-tracker.md");
  const editScript = path.join(dir, "tracker-edit.py");

  fs.mkdirSync(dir, { recursive: true });

  let createdTracker = false;
  if (!fs.existsSync(trackerFile)) {
    fs.writeFileSync(trackerFile, buildStarterTracker(now), "utf8");
    createdTracker = true;
  }

  fs.writeFileSync(editScript, TRACKER_EDIT_PY, { encoding: "utf8", mode: 0o755 });
  fs.chmodSync(editScript, 0o755);

  if (settingsFile) {
    saveTrackerSettings(settingsFile, { trackerPath: trackerFile });
  }

  let updatedPiAgentsMd = false;
  if (configurePiAgentsMd && piAgentsMd) {
    const resolvedAgentsMd = path.resolve(expandUserPath(piAgentsMd));
    fs.mkdirSync(path.dirname(resolvedAgentsMd), { recursive: true });
    const existing = fs.existsSync(resolvedAgentsMd) ? fs.readFileSync(resolvedAgentsMd, "utf8") : "";
    if (!existing.includes("tracker-edit.py") && !existing.includes("ticket-tracker.md")) {
      const snippet = buildPiAgentsSnippet(trackerFile, editScript);
      const sep = existing && !existing.endsWith("\n") ? "\n\n" : existing ? "\n" : "";
      fs.writeFileSync(resolvedAgentsMd, `${existing}${sep}${snippet}`, "utf8");
      updatedPiAgentsMd = true;
    }
  }

  return {
    trackerDir: dir,
    trackerFile,
    editScript,
    createdTracker,
    updatedPiAgentsMd,
  };
}
