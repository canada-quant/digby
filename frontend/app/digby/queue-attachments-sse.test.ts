/**
 * Regression pins for CodeSessionView.tsx unified queue, attachment-only
 * queued bubbles, concurrent queue EventSources, unexpected queued/
 * question_answered handling, cancelQueued bubble removal, and Turn 1 → Turn 2
 * escalating drain attach + user_message SSE handover.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const VIEW = readFileSync(join(__dirname, 'components/CodeSessionView.tsx'), 'utf8');

function region(src: string, start: string, end: string): string {
  const a = src.indexOf(start);
  if (a < 0) throw new Error(`missing start anchor: ${start}`);
  const b = src.indexOf(end, a);
  if (b < 0) throw new Error(`missing end anchor: ${end}`);
  return src.slice(a, b);
}

describe('CodeSessionView — unified queue, attachments & SSE handover pins', () => {
  it('queuePlainBehindLive tracks concurrent EventSources in a Set, ignores routing/keepalive, handles question_answered, and invokes onFailed on error and onerror', () => {
    expect(VIEW).toContain('const plainQueueEsRef = useRef<Set<EventSource>>(new Set());');
    const fn = region(VIEW, 'const queuePlainBehindLive = async (', 'const startRerun = async (');
    expect(fn).toContain('plainQueueEsRef.current.add(qes);');
    expect(fn).toContain('plainQueueEsRef.current.delete(qes);');
    expect(fn).toContain("if (msg.type === 'routing' || msg.type === 'keepalive') return;");
    expect(fn).toContain("else if (msg.type === 'question_answered') {");
    expect(fn).toContain('opts?.onQuestionAnswered?.({ messageId, questionId });');
    expect(fn).toContain("else if (msg.type === 'error') {");
    expect(fn).toContain('opts?.onFailed?.(reason);');
    expect(fn).toContain('qes.onerror = () => {');
    expect(fn).toContain("opts?.onFailed?.('Connection lost while queueing the message.');");
  });

  it('retains image-only / attachment-only queued echoes in pendingSteerIds on Turn 1 complete', () => {
    const block = region(VIEW, 'if (plainRef.current) {\n          setPendingSteerIds(', '        } else {\n          setPendingSteerIds(new Set());');
    expect(block).toContain("String(m.content ?? '').trim() || (m.plainMeta?.attachments?.length ?? 0) > 0");
  });

  it('stamps uploadId onto optimistic echo attachments so attachment-only reconciliation matches server rows', () => {
    const block = region(VIEW, 'const echoMeta = escalationOf', 'const echoId = nextTmpEchoIdRef.current();');
    expect(block).toContain('uploadId: a.uploadId');
  });

  it('cancelQueued removes pending-<id> and mapped tmp-* echoes immediately on success', () => {
    const fn = region(VIEW, 'const cancelQueued = (pendingId: string) => {', 'const moveQueued = (');
    expect(fn).toContain('`${PENDING_ROW_PREFIX}${pendingId}`');
    expect(fn).toContain('plainEchoToPendingRef.current.entries()');
    expect(fn).toContain('plainEchoToPendingRef.current.delete(echoId);');
    expect(fn).toContain('setMessages(prev => {');
    expect(fn).toContain('setPendingSteerIds(prev => {');
  });

  it('connectStream handles unexpected queued frames by closing the stream, tracking the echo, refreshing the queue, and attaching to the live run', () => {
    const block = region(VIEW, "if (type === 'queued') {", "if (type === 'question_answered') {");
    expect(block).toContain('terminal = true;');
    expect(block).toContain('finish();');
    expect(block).toContain('setPendingSteerIds(prev => new Set(prev).add(pendingSendEchoId));');
    expect(block).toContain('plainEchoToPendingRef.current.set(pendingSendEchoId, pendingId);');
    expect(block).toContain('void refreshQueueRef.current?.(sid);');
    expect(block).toContain("connectStream(sid, '', { attach: true });");
  });

  it('connectStream handles buffered user_message SSE frames to promote Turn 2 drained user messages immediately out of queuedEchoes', () => {
    const block = region(VIEW, "if (type === 'user_message') {", "if (type === 'imessage-draft')");
    expect(block).toContain('`${PENDING_ROW_PREFIX}${pendingId}`');
    expect(block).toContain('plainEchoToPendingRef.current.delete(echoId);');
    expect(block).toContain('setMessages(prev => {');
    expect(block).toContain('setPendingSteerIds(prev => {');
    expect(block).toContain('void refreshQueueRef.current?.(sid);');
  });

  it('Turn 1 complete runs escalating [250, 750, 1500, 3000, 6000] ms drain probe when queuedCount > 0 or pendingSteerIds is non-empty and calls reloadPlain(sid) on attach', () => {
    const block = region(VIEW, 'const hasQueuedBehind =', 'if (opts?.attach && sid) {');
    expect(block).toContain("typeof data?.queuedCount === 'number' && data.queuedCount > 0");
    expect(block).toContain('pendingSteerIdsRef.current.size > 0');
    expect(block).toContain('[250, 750, 1500, 3000, 6000]');
    expect(block).toContain("connectStream(sid, '', { attach: true });");
    expect(block).toContain('void reloadPlain(sid);');
  });
});
