#!/usr/bin/env node
/**
 * Digby ACP adapter (owner gap audit #7, 2026-11-18) — the Agent Client Protocol
 * (agentclientprotocol.com) over stdio, bridged onto Digby's own run events.
 *
 * ACP is the editor protocol 50+ agents and editors implement (Zed and JetBrains
 * natively). This adapter lets any ACP client drive a Digby chat agent: the
 * editor spawns this process, speaks ACP over stdio, and Digby's agent runs
 * stream back as ACP session updates.
 *
 * Wire: JSON-RPC 2.0, one message per line, on stdin → stdout (the ACP stdio
 * transport). Methods implemented (v1):
 *   initialize      → protocolVersion + agentCapabilities
 *   session/new     → a Digby chat is created (POST /chats); its id IS the ACP session id
 *   session/prompt  → the message rides GET /stream (SSE); the run's events map:
 *                       chunk       → session/update agent_message_chunk
 *                       tool_call   → session/update tool_call (pending)
 *                       tool_result → session/update tool_call_update (completed)
 *                       progress    → session/update agent_thought_chunk
 *                       complete    → the prompt responds { stopReason: 'end_turn' }
 *   session/cancel  → POST /agent/stop (the run's own cancel)
 *
 * Config (env):
 *   DIGBY_ACP_URL    the Digby crossmodel API base (default http://127.0.0.1:4000/api/crossmodel)
 *   DIGBY_ACP_TOKEN  a Digby bearer token (REQUIRED — the adapter acts as that user)
 *
 * Zero dependencies: node's global fetch + readline. Run:
 *   DIGBY_ACP_TOKEN=… node backend/scripts/acp-server.mjs
 */

const BASE = (process.env.DIGBY_ACP_URL || 'http://127.0.0.1:4000/api/crossmodel').replace(/\/$/, '');
const TOKEN = process.env.DIGBY_ACP_TOKEN || '';
const ACP_PROTOCOL_VERSION = 1;

const sessions = new Map(); // acpSessionId → { chatId }

function write(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}
function reply(id, result) { write({ jsonrpc: '2.0', id, result }); }
function replyError(id, code, message) { write({ jsonrpc: '2.0', id, error: { code, message } }); }
function notify(method, params) { write({ jsonrpc: '2.0', method, params }); }

async function digby(path, init = {}) {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`Digby ${path} → HTTP ${res.status}`);
  return res;
}

async function handleInitialize(id, params) {
  reply(id, {
    protocolVersion: ACP_PROTOCOL_VERSION,
    agentCapabilities: { promptCapabilities: { text: true } },
    agentInfo: { name: 'digby', version: '1.0.0' },
    authMethods: [],
  });
}

async function handleSessionNew(id, params) {
  if (!TOKEN) { replyError(id, -32000, 'DIGBY_ACP_TOKEN is not set — the adapter cannot authenticate to Digby.'); return; }
  const cwd = String(params?.cwd ?? '');
  const res = await digby('/chats', { method: 'POST', body: JSON.stringify({ title: cwd ? `ACP: ${cwd.split('/').pop()}` : 'ACP session' }) });
  const j = await res.json().catch(() => ({}));
  const chatId = j?.data?.id || j?.data?.chat?.id || j?.id;
  if (!chatId) { replyError(id, -32603, 'Digby did not return a chat id'); return; }
  sessions.set(chatId, { chatId });
  reply(id, { sessionId: chatId });
}

/** Map a Digby stream event to ACP session/update notifications. */
function mapEvent(sessionId, type, data) {
  if (type === 'chunk' && data?.content) {
    notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: String(data.content) } } });
  } else if (type === 'tool_call' && data?.name) {
    notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: String(data.id ?? data.name), title: String(data.name), kind: 'other', status: 'pending' } });
  } else if (type === 'tool_result') {
    notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: String(data?.id ?? data?.name ?? 'tool'), status: 'completed', ...(data?.result ? { content: [{ type: 'content', content: { type: 'text', text: String(data.result).slice(0, 4000) } }] } : {}) } });
  } else if (type === 'progress' && data?.message) {
    notify('session/update', { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: String(data.message).slice(0, 500) } } });
  }
}

async function handlePrompt(id, params) {
  const sessionId = String(params?.sessionId ?? '');
  const sess = sessions.get(sessionId);
  if (!sess) { replyError(id, -32602, `unknown session ${sessionId}`); return; }
  const text = (params?.prompt ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
  if (!text.trim()) { reply(id, { stopReason: 'end_turn' }); return; }
  const url = `${BASE}/stream?chatId=${encodeURIComponent(sessionId)}&message=${encodeURIComponent(text)}&token=${encodeURIComponent(TOKEN)}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'text/event-stream' } });
  if (!res.ok || !res.body) { replyError(id, -32603, `Digby stream → HTTP ${res.status}`); return; }
  // Consume the SSE stream; each `data: {type, data}` frame maps to ACP.
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let stop = 'end_turn';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, idx); buf = buf.slice(idx + 2);
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        let ev; try { ev = JSON.parse(line.slice(6)); } catch { continue; }
        if (ev.type === 'complete') { mapEvent(sessionId, 'complete', ev.data); reader.cancel().catch(() => {}); return reply(id, { stopReason: stop }); }
        mapEvent(sessionId, ev.type, ev.data);
        if (ev.type === 'error') stop = 'error';
      }
    }
  }
  reply(id, { stopReason: stop });
}

async function handleCancel(params) {
  const sessionId = String(params?.sessionId ?? '');
  try { await digby('/agent/stop', { method: 'POST', body: JSON.stringify({ chatId: sessionId }) }); } catch { /* best effort */ }
}

import readline from 'node:readline';
const lines = readline.createInterface({ input: process.stdin, terminal: false });
lines.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  let msg; try { msg = JSON.parse(t); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'initialize') handleInitialize(id, params).catch((e) => replyError(id, -32603, String(e?.message ?? e)));
  else if (method === 'session/new') handleSessionNew(id, params).catch((e) => replyError(id, -32603, String(e?.message ?? e)));
  else if (method === 'session/prompt') handlePrompt(id, params).catch((e) => replyError(id, -32603, String(e?.message ?? e)));
  else if (method === 'session/cancel') handleCancel(params).catch(() => {});
  else if (id !== undefined) replyError(id, -32601, `method ${method} not implemented (v1 adapter: initialize, session/new, session/prompt, session/cancel)`);
});
lines.on('close', () => process.exit(0));
