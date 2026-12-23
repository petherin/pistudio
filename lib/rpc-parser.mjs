/**
 * Strict LF-only JSONL framing (per Pi RPC spec: never split on U+2028/U+2029)
 * and session message normalization helpers.
 */

export function consumeJsonlChunk(buffer, chunk) {
  let buf = buffer + chunk;
  const records = [];
  const errors = [];
  let idx;
  while ((idx = buf.indexOf("\n")) !== -1) {
    let line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch (err) {
      errors.push({ line, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { records, errors, remainder: buf };
}

const MAX_TOOL_OUTPUT = 20_000;

// Every chat update resends the whole message, so long output keeps only its start and end.
function toolOutputText(content) {
  const text = (Array.isArray(content) ? content : [])
    .map((b) => (b?.type === "text" ? b.text : b?.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
  if (text.length <= MAX_TOOL_OUTPUT) return text;
  const half = MAX_TOOL_OUTPUT / 2;
  return `${text.slice(0, half)}\n\n… ${text.length - MAX_TOOL_OUTPUT} characters hidden …\n\n${text.slice(-half)}`;
}

/** Records a tool's outcome. Live events and saved `toolResult` messages share these fields. */
export function finishToolCall(call, { content, isError, durationMs }) {
  Object.assign(call, { done: true, isError: !!isError, output: toolOutputText(content), durationMs });
}

/** Adds streamed text to its content block and returns that block's position in `parts`. */
export function appendDelta(parts, type, block, delta) {
  let at = parts.findIndex((p) => p.block === block);
  if (at < 0) at = parts.push({ type, text: "", block }) - 1;
  parts[at].text += delta;
  return at;
}

/** Applies a finished message's content, which is authoritative over anything streamed. */
export function syncParts(parts, content) {
  (Array.isArray(content) ? content : []).forEach((b, block) => {
    if (b?.type === "toolCall") {
      if (!parts.some((p) => p.type === "tool" && p.id === b.id)) parts.push({ type: "tool", id: b.id, name: b.name, args: b.arguments || {}, done: false });
      return;
    }
    const text = b?.type === "text" ? b.text : b?.type === "thinking" ? b.thinking : null;
    if (typeof text !== "string") return;
    const part = parts.find((p) => p.block === block);
    if (part) part.text = text;
    else if (text.trim()) parts.push({ type: b.type, text, block });
  });
}

/** The answer is the last text block; any text before it was a progress update. */
export const replyText = (msg) => msg?.parts?.findLast((p) => p.type === "text" && p.text.trim())?.text || "";

export function normalizeHistoryMessages(rawMessages) {
  if (!Array.isArray(rawMessages)) return [];
  const messages = [];
  const callsById = new Map();
  for (const m of rawMessages) {
    if (m?.role === "toolResult" && callsById.has(m.toolCallId)) finishToolCall(callsById.get(m.toolCallId), m);
    if (m?.role !== "user" && m?.role !== "assistant") continue;
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? m.content : [];
    const msg = { id: `h-${messages.length}-${m.timestamp ?? 0}`, role: m.role, ts: m.timestamp ?? null };
    if (m.role === "assistant") {
      msg.parts = [];
      syncParts(msg.parts, blocks);
      for (const p of msg.parts) if (p.type === "tool") callsById.set(p.id, p);
    } else {
      msg.text = blocks
        .filter((b) => b?.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("");
    }
    messages.push(msg);
  }
  return messages;
}

/**
 * Takes back messages Pi handed over from its queue. Returns the chat without them, and their text to edit and resend.
 * Pi returns a slash command in its expanded form, so those fall back to the newest queued command.
 */
export function takeQueued(messages, queued) {
  const left = [...messages];
  const texts = [];
  let images = 0;
  for (const text of [...queued].reverse()) {
    const typed = (m) => m.text.replace(/ \[\+\d+ image\(s\)\]$/, "");
    const waiting = (m) => m.role === "user" && / \((steer|follow_up)\)$/.test(m.from || "");
    let at = left.findLastIndex((m) => waiting(m) && typed(m) === text);
    if (at < 0) at = left.findLastIndex((m) => waiting(m) && m.text.startsWith("/"));
    if (at < 0) {
      texts.unshift(text);
      continue;
    }
    const [m] = left.splice(at, 1);
    texts.unshift(typed(m));
    images += Number(/ \[\+(\d+) image\(s\)\]$/.exec(m.text)?.[1] || 0);
  }
  return { messages: left, text: texts.join("\n\n"), images };
}
