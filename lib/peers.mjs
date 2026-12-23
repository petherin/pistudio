import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PAIR_TTL_MS = 2 * 60 * 1000;
const GRANT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_VERIFY_ATTEMPTS = 5;

function readRawSettings(settingsFile) {
  try {
    if (!fs.existsSync(settingsFile)) return {};
    const parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeRawSettings(settingsFile, data) {
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  const tmp = `${settingsFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, settingsFile);
}

export function hashToken(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

export function generatePairCode() {
  const num = crypto.randomInt(100_000, 1_000_000);
  const s = String(num);
  return `${s.slice(0, 3)}-${s.slice(3)}`;
}

export function normalizeCode(raw) {
  return String(raw || "").replace(/[^0-9]/g, "");
}

export function validatePeerUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || "").trim());
  } catch {
    throw new Error("Teammate Studio URL must be a valid URL (e.g. http://127.0.0.1:4175 or https://...).");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error("Teammate Studio URL must use http:// or https://.");
  }
  const loopback = u.hostname === "localhost" || u.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(u.hostname);
  if (u.protocol === "http:" && !loopback) {
    throw new Error("Non-loopback teammate URLs require HTTPS to protect bearer tokens.");
  }
  if (u.username || u.password || u.search || u.hash || u.pathname !== "/") {
    throw new Error("Teammate Studio URL must be an origin without credentials, path, query, or fragment.");
  }
  return u.origin;
}

export function loadPeerSettings(settingsFile) {
  const raw = readRawSettings(settingsFile).peers || {};
  const defaultName = os.userInfo().username || "Me";
  return {
    displayName: typeof raw.displayName === "string" && raw.displayName.trim() ? raw.displayName.trim() : defaultName,
    // Outbound peers (teammates whose Studios WE connect to)
    connections: Array.isArray(raw.connections)
      ? raw.connections
          .filter((c) => c && typeof c.id === "string" && typeof c.url === "string" && typeof c.token === "string")
          .map((c) => ({
            id: c.id,
            name: String(c.name || "Teammate").trim(),
            url: c.url.replace(/\/+$/, ""),
            scope: c.scope === "view" ? "view" : "message",
            token: c.token,
            enabled: c.enabled !== false,
            pairedAt: c.pairedAt || Date.now(),
          }))
      : [],
    // Inbound grants (teammates allowed to connect to OUR Studio — only SHA-256 token hashes stored!)
    grants: Array.isArray(raw.grants)
      ? raw.grants
          .filter((g) => g && typeof g.id === "string" && typeof g.tokenHash === "string")
          .map((g) => ({
            id: g.id,
            name: String(g.name || "Teammate").trim(),
            scope: g.scope === "view" ? "view" : "message",
            tokenHash: g.tokenHash,
            createdAt: g.createdAt || Date.now(),
            expiresAt: g.expiresAt || (g.createdAt || Date.now()) + GRANT_TTL_MS,
          }))
      : [],
  };
}

export function savePeerSettings(settingsFile, peers) {
  const existing = readRawSettings(settingsFile);
  writeRawSettings(settingsFile, { ...existing, peers });
  return peers;
}

export function publicPeerSettings(peers) {
  return {
    displayName: peers.displayName,
    connections: peers.connections.map(({ id, name, url, scope, enabled, pairedAt }) => ({
      id,
      name,
      url,
      scope,
      enabled,
      pairedAt,
    })),
    grants: peers.grants
      .filter((g) => !g.expiresAt || g.expiresAt > Date.now())
      .map(({ id, name, scope, createdAt, expiresAt }) => ({
        id,
        name,
        scope,
        createdAt,
        expiresAt,
      })),
  };
}

export class PeerPairingManager {
  constructor(settingsFile) {
    this.settingsFile = settingsFile;
    this.pending = new Map(); // requestId -> { requestId, requesterName, code, createdAt, expiresAt, approved, denied, scope, attempts }
  }

  pruneExpired(now = Date.now()) {
    for (const [id, req] of this.pending.entries()) {
      if (req.expiresAt <= now) this.pending.delete(id);
    }
  }

  createRequest(requesterName, { mutual = false, requesterUrl = "" } = {}, now = Date.now()) {
    this.pruneExpired(now);
    const name = String(requesterName || "").trim().slice(0, 60);
    if (!name) throw new Error("requesterName is required.");
    const cleanUrl = mutual && requesterUrl ? validatePeerUrl(requesterUrl) : "";
    const requestId = `pair-${crypto.randomBytes(10).toString("hex")}`;
    const code = generatePairCode();
    const entry = {
      requestId,
      requesterName: name,
      mutual: !!(mutual && cleanUrl),
      requesterUrl: cleanUrl,
      code,
      createdAt: now,
      expiresAt: now + PAIR_TTL_MS,
      approved: false,
      denied: false,
      scope: "message",
      attempts: 0,
    };
    this.pending.set(requestId, entry);
    return entry;
  }

  listPending(now = Date.now()) {
    this.pruneExpired(now);
    return [...this.pending.values()].filter((p) => !p.denied);
  }

  respond(requestId, { approve, scope = "message", confirmedRequesterUrl = "" } = {}) {
    this.pruneExpired();
    const req = this.pending.get(requestId);
    if (!req) throw new Error("Pairing request not found or expired.");
    if (!approve) {
      req.denied = true;
      this.pending.delete(requestId);
      return { ok: true, approved: false, requestId };
    }
    if (req.mutual && confirmedRequesterUrl !== req.requesterUrl) {
      throw new Error("Explicitly confirm the displayed reverse connection URL before approving mutual pairing.");
    }
    req.approved = true;
    req.scope = scope === "view" ? "view" : "message";
    return { ok: true, approved: true, requestId, scope: req.scope };
  }

  verify(requestId, codeInput, now = Date.now()) {
    this.pruneExpired(now);
    const req = this.pending.get(requestId);
    if (!req) return { ok: false, status: 404, error: "Pairing request not found or expired." };
    if (req.denied) return { ok: false, status: 403, error: "Pairing request was denied." };
    if (!req.approved) {
      return { ok: false, status: 403, error: "Waiting for the host to approve your pairing request in their Pi Studio." };
    }
    const given = normalizeCode(codeInput);
    const expected = normalizeCode(req.code);
    const match =
      given.length === expected.length &&
      given.length === 6 &&
      crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!match) {
      req.attempts += 1;
      if (req.attempts >= MAX_VERIFY_ATTEMPTS) {
        this.pending.delete(requestId);
        return { ok: false, status: 401, error: "Too many invalid codes; pairing request cancelled." };
      }
      return { ok: false, status: 401, error: "Invalid verification code." };
    }

    this.pending.delete(requestId);
    const token = crypto.randomBytes(32).toString("hex");
    const peers = loadPeerSettings(this.settingsFile);
    const grant = {
      id: `grant-${crypto.randomBytes(6).toString("hex")}`,
      name: req.requesterName,
      scope: req.scope,
      tokenHash: hashToken(token),
      createdAt: now,
      expiresAt: now + GRANT_TTL_MS,
    };
    peers.grants.push(grant);
    savePeerSettings(this.settingsFile, peers);
    return {
      ok: true,
      status: 200,
      token,
      hostName: peers.displayName,
      scope: grant.scope,
      grantId: grant.id,
      mutual: req.mutual,
      requesterName: req.requesterName,
      requesterUrl: req.requesterUrl,
    };
  }

  createGrantForPeer(peerName, scope = "message", now = Date.now()) {
    const token = crypto.randomBytes(32).toString("hex");
    const peers = loadPeerSettings(this.settingsFile);
    const grant = {
      id: `grant-${crypto.randomBytes(6).toString("hex")}`,
      name: String(peerName || "Teammate").trim().slice(0, 60),
      scope: scope === "view" ? "view" : "message",
      tokenHash: hashToken(token),
      createdAt: now,
      expiresAt: now + GRANT_TTL_MS,
    };
    peers.grants.push(grant);
    savePeerSettings(this.settingsFile, peers);
    return { token, grant };
  }

  authenticate(authHeader, now = Date.now()) {
    const m = String(authHeader || "").match(/^Bearer\s+([0-9a-f]{32,128})$/i);
    if (!m) return null;
    const givenHash = hashToken(m[1]);
    const peers = loadPeerSettings(this.settingsFile);
    for (const grant of peers.grants) {
      if (grant.expiresAt && grant.expiresAt <= now) continue;
      if (
        grant.tokenHash.length === givenHash.length &&
        crypto.timingSafeEqual(Buffer.from(grant.tokenHash), Buffer.from(givenHash))
      ) {
        return grant;
      }
    }
    return null;
  }

  revokeGrant(grantId) {
    const peers = loadPeerSettings(this.settingsFile);
    const before = peers.grants.length;
    peers.grants = peers.grants.filter((g) => g.id !== grantId);
    savePeerSettings(this.settingsFile, peers);
    return peers.grants.length < before;
  }

  renameGrant(grantId, name) {
    const peers = loadPeerSettings(this.settingsFile);
    const g = peers.grants.find((x) => x.id === grantId);
    if (!g) return false;
    g.name = String(name || g.name).trim().slice(0, 60);
    savePeerSettings(this.settingsFile, peers);
    return true;
  }

  addConnection({ name, url, scope, token }) {
    const cleanUrl = validatePeerUrl(url);
    const peers = loadPeerSettings(this.settingsFile);
    const existingIdx = peers.connections.findIndex((c) => c.url === cleanUrl);
    const entry = {
      id: existingIdx >= 0 ? peers.connections[existingIdx].id : `peer-${crypto.randomBytes(6).toString("hex")}`,
      name: String(name || "Teammate").trim(),
      url: cleanUrl,
      scope: scope === "view" ? "view" : "message",
      token,
      enabled: true,
      pairedAt: Date.now(),
    };
    if (existingIdx >= 0) peers.connections[existingIdx] = entry;
    else peers.connections.push(entry);
    savePeerSettings(this.settingsFile, peers);
    return entry;
  }

  removeConnection(connId) {
    const peers = loadPeerSettings(this.settingsFile);
    const before = peers.connections.length;
    peers.connections = peers.connections.filter((c) => c.id !== connId);
    savePeerSettings(this.settingsFile, peers);
    return peers.connections.length < before;
  }

  setDisplayName(displayName) {
    const clean = String(displayName || "").trim().slice(0, 60);
    if (!clean) throw new Error("Display name cannot be empty.");
    const peers = loadPeerSettings(this.settingsFile);
    peers.displayName = clean;
    savePeerSettings(this.settingsFile, peers);
    return peers;
  }
}

export function normalizePeerAgent(conn, remoteAgent, index = 0) {
  const remoteId = String(remoteAgent.id || "");
  const suffix = crypto.createHash("sha256").update(`${conn.id}:${remoteId}`).digest("hex").slice(0, 8);
  const slug = `${conn.id}-${remoteId}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const sourceLabel = remoteAgent.kind === "cloud"
    ? `${conn.name} · ${remoteAgent.cloudMeta?.sourceLabel || "Cloud"}`
    : `${conn.name} · Local`;
  return {
    ...remoteAgent,
    id: `peer-${slug}-${suffix}`,
    kind: "cloud",
    cloudSource: "peer",
    peerId: conn.id,
    ownerName: conn.name,
    role: `${conn.name} · ${remoteAgent.role || "Agent"}`,
    x: 140 + (index % 3) * 235,
    y: 540 + Math.floor(index / 3) * 235,
    messages: Array.isArray(remoteAgent.messages) ? remoteAgent.messages : [],
    cloudMeta: {
      ...(remoteAgent.cloudMeta || {}),
      source: "peer",
      peerId: conn.id,
      ownerName: conn.name,
      sourceLabel,
      externalId: remoteId,
      scope: conn.scope,
    },
  };
}

export async function listPeerAgents(conn, { fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(`${validatePeerUrl(conn.url)}/api/peer/agents`, {
    redirect: "error",
    headers: { Authorization: `Bearer ${conn.token}`, Accept: "application/json" },
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error(`Access revoked or unauthorized by ${conn.name} (${res.status})`);
  }
  if (!res.ok) throw new Error(`Peer ${conn.name} error (${res.status})`);
  const data = await res.json();
  const list = Array.isArray(data?.agents) ? data.agents : [];
  return list.map((a, idx) => normalizePeerAgent(conn, a, idx));
}

export async function fetchPeerAgentConversation(agent, conn, { fetchImpl = globalThis.fetch } = {}) {
  const extId = encodeURIComponent(agent.cloudMeta?.externalId || "");
  const res = await fetchImpl(`${validatePeerUrl(conn.url)}/api/peer/agents/${extId}`, {
    redirect: "error",
    headers: { Authorization: `Bearer ${conn.token}`, Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Peer ${conn.name} error (${res.status})`);
  const data = await res.json();
  return normalizePeerAgent(conn, { ...(data.agent || {}), messages: data.messages || [] }, 0);
}

export async function sendPeerAgentMessage(agent, message, conn, { fetchImpl = globalThis.fetch } = {}) {
  const extId = encodeURIComponent(agent.cloudMeta?.externalId || "");
  const res = await fetchImpl(`${validatePeerUrl(conn.url)}/api/peer/agents/${extId}/prompt`, {
    redirect: "error",
    method: "POST",
    headers: {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ message: String(message || "") }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Peer ${conn.name} rejected message (${res.status})`);
  return await fetchPeerAgentConversation(agent, conn, { fetchImpl });
}
