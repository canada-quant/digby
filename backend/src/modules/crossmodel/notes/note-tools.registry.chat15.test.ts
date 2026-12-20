/**
 * CHAT-15 — the note tools in the run tool registry (coding/agent.ts).
 *
 * Pins: the chat lead's tool list carries all four (so the description
 * budget lint reads them); a coding session's list carries none (chat-only,
 * the coding roster's 128-tool arithmetic unchanged); the agent routes a
 * note call to the notes executor and filters the tools per run.
 */

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32) } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() }, redisSubscriber: { subscribe: jest.fn(), on: jest.fn() } }));

import * as fs from 'fs';
import * as path from 'path';
import { CHAT_ORCH_TOOLS, runToolSchemasForProbe } from '../../digby/coding/agent';
import { NOTE_TOOL_NAMES } from './note-tool-schemas';
import { CHAT_LEAK_TOOL_NAMES, firedReplayUnsafeTool } from '../../digby/chat-agent/tool-call-leak';
import { isWriteToolName } from '../../digby/chat-agent/unbacked-claim';
import { sharedPolicyAllowsTool, sharedToolPolicyFor } from '../shared-chats/shared-tools';

const names = (kind: 'chat' | 'coding') => new Set(runToolSchemasForProbe({ kind, supervisorTools: true, allowSubagents: true }).map((t: any) => t.function.name));

describe('note tools in the run registry', () => {
  it('the chat lead is offered all four; a coding session none', () => {
    const chat = names('chat');
    const coding = names('coding');
    for (const n of NOTE_TOOL_NAMES) {
      expect(CHAT_ORCH_TOOLS.has(n)).toBe(true);
      expect(chat.has(n)).toBe(true);
      expect(coding.has(n)).toBe(false);
    }
  });

  it('the chat seam knows them: a leaked call is caught, a note write is replay-unsafe and backs a "saved it" claim', () => {
    for (const n of NOTE_TOOL_NAMES) expect(CHAT_LEAK_TOOL_NAMES.has(n)).toBe(true);
    expect(firedReplayUnsafeTool([{ type: 'tool_call', name: 'read_note' }, { type: 'tool_call', name: 'create_note' }])).toBe('create_note');
    expect(firedReplayUnsafeTool([{ type: 'tool_call', name: 'list_notes' }, { type: 'tool_call', name: 'read_note' }])).toBeNull();
    expect(isWriteToolName('edit_note')).toBe(true);
    expect(isWriteToolName('create_note')).toBe(true);
    expect(isWriteToolName('read_note')).toBe(false);
  });

  it('a shared chat participant\'s turn never gets them — shared-safe or widened (the executor is the second wall)', () => {
    for (const widened of [false, true]) {
      for (const n of NOTE_TOOL_NAMES) expect(sharedPolicyAllowsTool(n, sharedToolPolicyFor(widened))).toBe(false);
    }
  });

  it('the agent routes a note call to the notes executor and filters the tools per run', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'digby', 'coding', 'agent.ts'), 'utf8');
    expect(src).toMatch(/if \(isNoteToolName\(tc\.name\)\) \{\s*const \{ executeNoteTool \} = await import\('\.\.\/\.\.\/crossmodel\/notes\/note-tools'\);/);
    expect(src).toContain('offered = await notesToolsOffered({ userId: input.userId, sessionId: input.sessionId, role: opts.role ?? null, peerResearch: opts.peerResearch === true });');
  });
});
