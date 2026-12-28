/**
 * SUP-4 — the meeting record's state machine over adapter events: the
 * start → lobby → joined → leave path, lobby timeout and the other
 * before-admission failures, ended / removed / alone / "Digby leave" after it,
 * and terminal states never moving again.
 */

import { endReasonSentence, isTerminal, nextMeetingState, type AdapterStateEvent } from './meeting-state';
import type { MeetingState } from './meeting-limits';

function run(events: AdapterStateEvent[], start: MeetingState = 'joining') {
  let state = start;
  let joined = false;
  let endReason: string | null = null;
  let error: string | null = null;
  const path: string[] = [state];
  for (const ev of events) {
    const c = nextMeetingState(state, joined, ev);
    if (!c) continue;
    state = c.state;
    if (c.joined) joined = true;
    if (c.endReason) endReason = c.endReason;
    if (c.error) error = c.error;
    path.push(state);
  }
  return { state, joined, endReason, error, path };
}

describe('meeting state machine', () => {
  it('start → lobby → admitted → leave', () => {
    const r = run([
      { type: 'state', state: 'navigating' },
      { type: 'state', state: 'prejoin' },
      { type: 'state', state: 'lobby' },
      { type: 'state', state: 'joined' },
      { type: 'state', state: 'leaving' },
      { type: 'ended', reason: 'requested' },
    ]);
    expect(r.path).toEqual(['joining', 'lobby', 'joined', 'leaving', 'ended']);
    expect(r).toMatchObject({ joined: true, endReason: 'requested' });
  });

  it('admitted straight from pre-join (no lobby)', () => {
    expect(run([{ type: 'state', state: 'prejoin' }, { type: 'state', state: 'joined' }]).path).toEqual(['joining', 'joined']);
  });

  it.each(['lobby_timeout', 'denied', 'sign_in_required', 'join_failed', 'error', 'lost'])('%s before admission is a FAILURE', (reason) => {
    const r = run([{ type: 'state', state: 'lobby' }, { type: 'ended', reason, detail: 'why' }]);
    expect(r).toMatchObject({ state: 'failed', joined: false, endReason: reason, error: 'why' });
  });

  it('the lobby timeout path: waiting in the lobby, then given up', () => {
    const r = run([{ type: 'state', state: 'prejoin' }, { type: 'state', state: 'lobby' }, { type: 'ended', reason: 'lobby_timeout' }]);
    expect(r.path).toEqual(['joining', 'lobby', 'failed']);
    expect(endReasonSentence(r.endReason)).toMatch(/lobby/);
  });

  it('the owner stopping it before admission, or the meeting ending while it waited, is a plain ending', () => {
    expect(run([{ type: 'state', state: 'lobby' }, { type: 'ended', reason: 'requested' }]).state).toBe('ended');
    expect(run([{ type: 'state', state: 'lobby' }, { type: 'ended', reason: 'ended' }]).state).toBe('ended');
  });

  it.each(['ended', 'removed', 'alone', 'leave_command', 'max_duration', 'error'])('%s after admission ends the meeting', (reason) => {
    const r = run([{ type: 'state', state: 'joined' }, { type: 'ended', reason }]);
    expect(r).toMatchObject({ state: 'ended', joined: true, endReason: reason });
  });

  it('terminal states never move; late events are ignored', () => {
    for (const s of ['ended', 'failed'] as const) {
      expect(isTerminal(s)).toBe(true);
      expect(nextMeetingState(s, true, { type: 'state', state: 'joined' })).toBeNull();
      expect(nextMeetingState(s, true, { type: 'ended', reason: 'removed' })).toBeNull();
    }
  });

  it('out-of-order state events do not go backwards', () => {
    expect(nextMeetingState('joined', true, { type: 'state', state: 'lobby' })).toBeNull();
    expect(nextMeetingState('leaving', true, { type: 'state', state: 'joined' })).toBeNull();
  });

  it('every end reason reads as a sentence', () => {
    for (const r of ['ended', 'removed', 'alone', 'leave_command', 'requested', 'owner_left', 'owner_stopped', 'local_idle_timeout', 'lobby_timeout', 'denied', 'sign_in_required', 'join_failed', 'max_duration', 'lost', 'error', 'whatever']) {
      expect(endReasonSentence(r)).toMatch(/\.$/);
    }
    expect(endReasonSentence('leave_command')).toContain('Digby leave');
    expect(endReasonSentence('local_idle_timeout')).toContain('inactivity');
  });
});
