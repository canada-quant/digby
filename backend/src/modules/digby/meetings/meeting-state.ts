/**
 * SUP-4 meetings — the meeting record's STATE MACHINE, driven by the browser
 * service's adapter events. Pure.
 *
 *   joining ──state:lobby──▶ lobby ──state:joined──▶ joined ──▶ leaving ──▶ ended
 *      │                       │                        │
 *      └──────── ended:<reason> (never admitted) ───────┴──▶ failed | ended
 *
 * An `ended` event before the agent was ever admitted is a FAILURE (lobby
 * timeout, denied, sign-in only, join failed, error) — except an owner's own
 * stop (`requested` / `owner_left`) or a meeting that ended while waiting,
 * which are plain endings. Terminal states never move again (a late event
 * after the end is ignored).
 */

import type { MeetingState } from './meeting-limits';

/** The events the pump applies (browser-service MeetingEvent, as far as state goes). */
export type AdapterStateEvent =
  | { type: 'state'; state: 'navigating' | 'prejoin' | 'lobby' | 'joined' | 'leaving' }
  | { type: 'ended'; reason: string; detail?: string };

export interface StateChange {
  state: MeetingState;
  /** Set when this event is the admission. */
  joined?: true;
  /** Set when this event ends the meeting. */
  endReason?: string;
  error?: string;
}

export const TERMINAL_STATES: readonly MeetingState[] = ['ended', 'failed'];

export function isTerminal(state: string): boolean {
  return (TERMINAL_STATES as readonly string[]).includes(state);
}

const FAILURE_BEFORE_JOIN = new Set(['lobby_timeout', 'denied', 'sign_in_required', 'join_failed', 'error', 'lost']);

/** The next state for one adapter event, or null when it changes nothing. */
export function nextMeetingState(current: MeetingState, everJoined: boolean, ev: AdapterStateEvent): StateChange | null {
  if (isTerminal(current)) return null;
  if (ev.type === 'state') {
    switch (ev.state) {
      case 'navigating':
      case 'prejoin':
        return null; // still `joining`
      case 'lobby':
        return current === 'joining' ? { state: 'lobby' } : null;
      case 'joined':
        return current === 'joining' || current === 'lobby' ? { state: 'joined', joined: true } : null;
      case 'leaving':
        return current === 'joined' ? { state: 'leaving' } : null;
      default:
        return null;
    }
  }
  const reason = String(ev.reason || 'ended');
  const failed = !everJoined && FAILURE_BEFORE_JOIN.has(reason);
  return {
    state: failed ? 'failed' : 'ended',
    endReason: reason,
    ...(failed && ev.detail ? { error: String(ev.detail).slice(0, 300) } : {}),
  };
}

/** A sentence for the end reason (the meeting chat, the summary header, the UI). Pure. */
export function endReasonSentence(reason: string | null | undefined): string {
  switch (reason) {
    case 'ended': return 'The meeting ended.';
    case 'removed': return 'Someone removed me from the meeting.';
    case 'alone': return 'I left because everyone else had left.';
    case 'leave_command': return 'Someone asked me to leave ("Digby leave"), so I left.';
    case 'requested':
    case 'owner_left': return 'You asked me to leave.';
    case 'owner_stopped': return 'You stopped local recording.';
    case 'local_idle_timeout': return 'Local recording ended after a period of inactivity.';
    case 'lobby_timeout': return 'Nobody let me in from the lobby in time.';
    case 'denied': return 'The host did not let me in.';
    case 'sign_in_required': return 'This meeting only admits signed-in accounts, so a guest cannot join.';
    case 'join_failed': return 'I could not find the controls to join this meeting.';
    case 'max_duration': return 'I left when the meeting reached the maximum length.';
    case 'lost': return 'I lost the connection to the meeting.';
    case 'error': return 'Something went wrong while I was in the meeting.';
    default: return 'The meeting ended.';
  }
}
