#!/usr/bin/env node
// Opt-in live diagnostic: uses provider quota, isolated cwd/session files, and no Studio agents.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { consumeJsonlChunk } from '../lib/rpc-parser.mjs';
import { BUNDLED_CURSOR_PACKAGE } from '../lib/cursor-extension.mjs';

if (!process.argv.includes('--live')) {
  console.log('Usage: node scripts/check-context.mjs --live [--provider=cursor] [--model=MODEL_ID]');
  console.log('Makes live model calls in a temporary workspace; never touches the Studio roster.');
  process.exit(0);
}
const option = (name, fallback) => process.argv.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=') || fallback;
const provider = option('provider', 'cursor');
const model = option('model', 'claude-opus-5-6-xhigh');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-context-check-'));
fs.chmodSync(dir, 0o700);
const sessions = path.join(dir, 'sessions');
const traceFile = path.join(dir, 'trace.jsonl');
const marker = `ORCHID-${Date.now().toString(36)}-742`;
const results = [];
let client;
console.log(`Artifacts: ${dir}\nProvider: ${provider}/${model}`);

// Instrument a disposable COPY, not the extension itself. Only synthetic test messages are logged.
let extension;
if (provider === 'cursor') {
  const packageDir = option('cursor-package', BUNDLED_CURSOR_PACKAGE);
  let source = fs.readFileSync(path.join(packageDir, 'dist/index.js'), 'utf8');
  const site = '  return { requestBytes, blobStore, conversationState };';
  if (source.split(site).length !== 2) throw new Error('Unrecognised Cursor request builder; refusing instrumentation');
  source = `import { appendFileSync as diagnosticAppend } from 'node:fs';\n` + source.replace(site, `  diagnosticAppend(${JSON.stringify(traceFile)}, JSON.stringify({ stage: 'cursor-request', roles: context.messages.map(m => m.role), messages: context.messages, historyTurns: conversationState.turns.length, blobCount: blobStore.size, requestBytes: requestBytes.length }) + '\\n');\n${site}`);
  const kvSite = '    const blobData = blobStore.get(blobIdKey);';
  if (source.split(kvSite).length !== 2) throw new Error('Unrecognised Cursor blob handler');
  source = source.replace(kvSite, `${kvSite}\n    diagnosticAppend(${JSON.stringify(traceFile)}, JSON.stringify({ stage: 'blob-read', id: blobIdKey, found: !!blobData, size: blobData?.length, preview: blobData ? Buffer.from(blobData).toString('utf8').slice(0, 300) : '' }) + '\\n');`);
  source += `\n diagnosticAppend(${JSON.stringify(traceFile)}, JSON.stringify({ stage: 'schemas', schemas: [ConversationStateStructureSchema, ConversationTurnStructureSchema, AgentConversationTurnStructureSchema, ConversationStepSchema, UserMessageSchema, AssistantMessageSchema].map(s => ({ name: s.typeName, fields: s.fields.map(f => ({ name: f.name, kind: f.fieldKind, scalar: f.scalar, message: f.message?.typeName })) })) }) + '\\n');\n`;
  extension = path.join(dir, 'cursor-diagnostic.mjs');
  fs.writeFileSync(extension, source, { mode: 0o600 });
  const modules = path.basename(path.dirname(packageDir)) === 'node_modules' ? path.dirname(packageDir) : path.join(import.meta.dirname, '..', 'node_modules');
  fs.symlinkSync(modules, path.join(dir, 'node_modules'), 'dir');
}

function start(resume = false) {
  const args = ['--mode', 'rpc', '--session-dir', sessions, '--no-extensions', '--no-skills', '--no-mcp', '--no-prompt-templates', '--no-tools', '--thinking', 'off', '--system-prompt', 'You are participating in a conversation-memory test. Answer only from the conversation. Do not use tools, files, or external services unless a message explicitly asks you to. If information is unavailable, say UNKNOWN.'];
  if (extension) args.push('-e', extension);
  if (resume) args.push('--continue');
  const proc = spawn(process.env.PI_BIN || 'pi', args, { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '', seq = 0, settled;
  const pending = new Map();
  const fail = err => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
    settled?.reject(err);
    settled = null;
  };
  proc.on('error', fail);
  proc.on('exit', code => fail(new Error(`Pi exited: ${code}`)));
  proc.stdin.on('error', fail);
  proc.stderr.on('data', chunk => fs.appendFileSync(path.join(dir, 'stderr.log'), chunk));
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', chunk => {
    const parsed = consumeJsonlChunk(buf, chunk); buf = parsed.remainder;
    for (const rec of parsed.records) {
      if (rec.type === 'response' && pending.has(rec.id)) {
        const p = pending.get(rec.id); pending.delete(rec.id);
        rec.success ? p.resolve(rec.data) : p.reject(new Error(rec.error));
      }
      if (rec.type === 'agent_settled') { settled?.resolve(); settled = null; }
    }
  });
  const command = cmd => new Promise((resolve, reject) => {
    const id = `check-${++seq}`;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout: ${cmd.type}`)); }, 120_000);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: err => { clearTimeout(timer); reject(err); } });
    proc.stdin.write(JSON.stringify({ ...cmd, id }) + '\n');
  });
  return {
    command,
    async prompt(message) {
      let timer;
      const done = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Model did not settle within 120s')), 120_000);
        settled = { resolve, reject };
      });
      try {
        await Promise.all([command({ type: 'prompt', message }), done]);
        const data = await command({ type: 'get_messages' });
        const assistant = data.messages.filter(m => m.role === 'assistant').at(-1);
        if (assistant?.stopReason === 'error') throw new Error(assistant.errorMessage);
        return { text: assistant?.content?.filter(b => b.type === 'text').map(b => b.text).join('') || '', count: data.messages.length };
      } finally { clearTimeout(timer); settled = null; }
    },
    async stop() {
      if (proc.exitCode !== null || proc.signalCode) return;
      const exited = once(proc, 'exit');
      proc.stdin.end();
      const timer = setTimeout(() => proc.kill('SIGTERM'), 5000);
      try { await exited; } finally { clearTimeout(timer); }
    },
  };
}
async function selectModel() {
  if (provider === 'cursor') await client.command({ type: 'prompt', message: '/cursor-sync-models' });
  await client.command({ type: 'set_model', provider, modelId: model });
}
async function check(name, prompt, expected) {
  const reply = await client.prompt(prompt);
  const row = { name, passed: reply.text.trim() === expected, ...reply };
  results.push(row); console.log(JSON.stringify(row));
}
try {
  client = start();
  await selectModel();
  await check('seed', `Remember this exact test label for this conversation: ${marker}. Reply with that label only.`, marker);
  await check('ordinary follow-up', 'What exact test label did I ask you to remember? Reply with the label only.', marker);
  if (process.argv.includes('--assistant-recall')) {
    const invented = await client.prompt('Invent a new short label of three lowercase words joined by hyphens. It must differ from my test label. Reply with your invented label only.');
    const label = invented.text.trim();
    if (!/^[a-z]+-[a-z]+-[a-z]+$/.test(label)) throw new Error('Assistant label did not match test format');
    await check('assistant-only recall', 'What exact three-word label did you just invent? Reply with your invented label only.', label);
  }
  const toolRecall = provider === 'cursor' && process.argv.includes('--tool-recall');
  const owner = `HERON-${Date.now().toString(36)}-318`;
  if (toolRecall) {
    // The owner is never mentioned in chat and the file is deleted, so only the saved tool result can answer later.
    const note = path.join(dir, 'note.txt');
    fs.writeFileSync(note, `colour: teal\nowner: ${owner}\n`);
    await check('tool use', 'Use your file reading tool to read note.txt, then reply with only the colour it lists.', 'teal');
    fs.rmSync(note);
  }
  const original = (await client.command({ type: 'get_state' })).sessionFile;
  await client.stop();
  client = start(true);
  await selectModel();
  await check('restart and continue', 'What exact test label did I ask you to remember earlier? Reply with the label only.', marker);
  if (toolRecall) await check('tool result recall after restart', 'Do not use any tools. What exact owner did the note.txt file you read earlier list? Reply with the owner only, or UNKNOWN.', owner);
  await client.command({ type: 'new_session' });
  await selectModel();
  await check('new session isolation', 'What exact test label did I ask you to remember earlier? Reply with the label only, or UNKNOWN if absent.', 'UNKNOWN');
  await client.command({ type: 'switch_session', sessionPath: original });
  await selectModel();
  await check('reopen original session', 'What exact test label did I ask you to remember earlier? Reply with the label only.', marker);
  process.exitCode = results.every(r => r.passed) ? 0 : 1;
} catch (err) {
  results.push({ error: err.message }); console.error(err.message); process.exitCode = 1;
} finally {
  await client?.stop();
  fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ provider, model, marker, results }, null, 2));
  console.log(`Results saved: ${path.join(dir, 'results.json')}`);
}
