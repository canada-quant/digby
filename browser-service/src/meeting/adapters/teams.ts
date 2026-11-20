/**
 * SUP-4 — Microsoft Teams adapter (Teams on the web: teams.microsoft.com
 * meetup-join links, the /meet/<id>?p= short links and teams.live.com).
 *
 * Guest flow: a launcher asks how to join ("Continue on this browser" / "Join
 * on the web instead"), then the pre-join screen takes a name, the camera and
 * mic switches and "Join now"; the lobby says "Someone in the meeting should
 * let you in soon". A tenant that does not let anonymous users join shows a
 * sign-in page — reported as sign_in_required. Captions sit behind More →
 * Language and speech → Turn on live captions.
 *
 * Selector sets newest first — see ./types.ts for the versioning rules.
 */

import type { MeetingAdapter, SelectorSet } from './types';

const TEAMS_2026_11: SelectorSet = {
  version: 'teams/2026-11',
  fingerprint: ['input[data-tid="prejoin-display-name-input"]', 'button[data-tid="hangup-main-btn"]', '[data-tid="closed-caption-renderer-wrapper"]'],
  prejoin: {
    continueInBrowser: ['button[data-tid="joinOnWeb"]', 'button:has-text("Continue on this browser")', 'a:has-text("Join on the web instead")', 'button:has-text("Join on the web instead")'],
    dismiss: ['button:has-text("Continue without audio or video")', 'button:has-text("Dismiss")'],
    nameInput: ['input[data-tid="prejoin-display-name-input"]', 'input[placeholder*="Type your name" i]'],
    micOff: ['[data-tid="toggle-mute"][aria-checked="true"]', '[role="switch"][title*="Mute mic" i][aria-checked="true"]'],
    cameraOff: ['[data-tid="toggle-video"][aria-checked="true"]', '[role="switch"][title*="Turn camera off" i][aria-checked="true"]'],
    join: ['button[data-tid="prejoin-join-button"]', 'button:has-text("Join now")'],
  },
  states: {
    lobby: [
      { text: 'Someone in the meeting should let you in soon' },
      { text: "We've let people in the meeting know you're waiting" },
      { text: "When the meeting starts, we'll let people know you're waiting" },
    ],
    admitted: ['button[data-tid="hangup-main-btn"]', '#hangup-button'],
    denied: [{ text: 'you were denied access to the meeting' }, { text: 'No one let you in' }],
    ended: [{ text: 'The meeting has ended' }, { text: 'This meeting has ended' }, { text: 'You left the meeting' }],
    removed: [{ text: "You've been removed from this meeting" }, { text: 'removed you from the meeting' }],
    signInRequired: [
      { text: 'Sign in to join this meeting' },
      { text: 'requires you to sign in' },
      { text: "doesn't allow anonymous users" },
    ],
  },
  captions: {
    toggle: ['button[data-tid="closed-captions-button"]'],
    toggleSequences: [
      ['#callingButtons-showMoreBtn', '#LanguageSpeechMenuControl-id', '#closed-captions-button'],
      ['button[aria-label="More"]', '[role="menuitem"]:has-text("Language and speech")', '[role="menuitem"]:has-text("Turn on live captions")'],
    ],
    toggleKeys: [],
    region: ['[data-tid="closed-caption-renderer-wrapper"]', '[data-tid="closed-captions-renderer"]'],
    entry: ['[data-tid="closed-caption-message"]', '.fui-ChatMessageCompact'],
    speaker: ['[data-tid="author"]'],
    text: ['[data-tid="closed-caption-text"]'],
    activeSpeaker: [],
  },
  chat: {
    open: ['button[data-tid="chat-button"]', '#chat-button', 'button[aria-label*="Chat" i]'],
    panel: ['[data-tid="message-pane-list-viewport"]', '[data-tid="chat-pane-list"]'],
    message: ['[data-tid="chat-pane-message"]', '.fui-ChatMessage'],
    sender: ['[data-tid="message-author-name"]'],
    body: ['[data-tid="chat-pane-message-body"]', '.fui-ChatMessage__body'],
    input: ['[data-tid="ckeditor"]', 'div[role="textbox"][contenteditable="true"]'],
    send: ['button[data-tid="newMessageCommands-send"]', 'button[name="send"]'],
  },
  participants: { count: ['[data-tid="roster-button-tile-count"]', 'button[data-tid="roster-button"]'] },
  leave: { button: ['button[data-tid="hangup-main-btn"]', '#hangup-button'], confirm: [] },
};

export const teamsAdapter: MeetingAdapter = {
  platform: 'teams',
  joinUrl: (url) => url,
  selectorSets: [TEAMS_2026_11],
};
