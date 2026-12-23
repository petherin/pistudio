import fs from "node:fs";
import path from "node:path";

// A cloud conversation retains peer input indefinitely. Persist the restriction
// across refreshes/restarts and propagate it before forwarding to another cloud.
export class PeerRelayPolicy {
  constructor(file) {
    this.file = file;
    this.restricted = new Set(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : []);
  }

  mark(agentId) {
    if (this.restricted.has(agentId)) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...this.restricted, agentId]), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.restricted.add(agentId);
  }

  allow(sourceId, target) {
    if (!this.restricted.has(sourceId)) return true;
    if (target.kind !== "cloud") return false;
    this.mark(target.id);
    return true;
  }
}
