/**
 * SUP-4 — Zoom adapter (the Zoom web client, /wc/join/<meeting id>).
 *
 * A zoom.us/j/<id> link opens a launcher that pushes the desktop app, so the
 * driver goes straight to the browser client (shared.ts zoomWebClientUrl),
 * keeping the passcode from the link. Guest flow: accept the cookie / terms
 * banner, type a name, mute and stop video on the preview, "Join"; a waiting
 * room shows "Please wait, the meeting host will let you in soon". A meeting
 * that needs a passcode the link does not carry, or an authenticated account,
 * is reported as sign_in_required. Captions: the "Captions" / "Show
 * Captions" control; the web client's subtitle lines often carry no speaker
 * name, so the active-speaker label fills it in.
 *
 * Selector sets newest first — see ./types.ts for the versioning rules.
 */

import { parseMeetingUrl, zoomWebClientUrl } from '../shared';
import type { MeetingAdapter, SelectorSet } from './types';

const ZOOM_WC_2026_11: SelectorSet = {
  version: 'zoom-wc/2026-11',
  fingerprint: ['#input-for-name', '.footer__leave-btn', '#live-transcription-subtitle'],
  prejoin: {
    continueInBrowser: ['a:has-text("Join from your browser")', 'button:has-text("Join from your browser")'],
    dismiss: ['#onetrust-accept-btn-handler', 'button:has-text("I Agree")', 'button:has-text("Accept Cookies")', 'button:has-text("Continue without audio or video")'],
    nameInput: ['#input-for-name', 'input#inputname', 'input[placeholder*="Your Name" i]'],
    micOff: ['#preview-audio-control-button[aria-label="Mute"]', 'button[aria-label="Mute"]'],
    cameraOff: ['#preview-video-control-button[aria-label="Stop Video"]', 'button[aria-label="Stop Video"]'],
    join: ['button.preview-join-button', 'button#joinBtn', 'button:has-text("Join")'],
  },
  states: {
    lobby: [
      { text: 'Please wait, the meeting host will let you in soon' },
      { text: "We've let them know you're here" },
      { text: 'Waiting for the host to start' },
    ],
    admitted: ['.footer__leave-btn', 'button[aria-label="Leave"]'],
    denied: [{ text: 'You have been denied entry' }, { text: 'Unable to join this meeting' }],
    ended: [{ text: 'This meeting has been ended by host' }, { text: 'This meeting has ended' }, { text: 'The meeting has ended' }],
    removed: [{ text: 'You have been removed from this meeting' }, { text: 'host has removed you' }],
    signInRequired: [
      { text: 'authorized attendees only' },
      { text: 'Please sign in to join this meeting' },
      { selector: '#input-for-pwd' },
    ],
  },
  captions: {
    toggle: ['button:has-text("Show Captions")', 'button[aria-label*="Show Captions" i]'],
    toggleSequences: [
      ['button[aria-label*="Captions" i]', 'li:has-text("Show Captions")'],
      ['button[aria-label="More meeting control "]', 'li:has-text("Captions")', 'li:has-text("Show Captions")'],
    ],
    toggleKeys: [],
    region: ['#live-transcription-subtitle', '.live-transcription-subtitle__box'],
    entry: ['.live-transcription-subtitle__item'],
    speaker: ['.live-transcription-subtitle__name'],
    text: ['.live-transcription-subtitle__text'],
    activeSpeaker: ['.speaker-active-container__video-frame .video-avatar__avatar-name', '.active-speaker-name'],
  },
  chat: {
    open: ['button[aria-label*="open the chat panel" i]', 'button[aria-label*="Chat" i]'],
    panel: ['.chat-container', '#chat-list-content'],
    message: ['.new-chat-message__container', '.chat-item__chat-info'],
    sender: ['.chat-item__sender', '.chat-item__left-container'],
    body: ['.new-chat-message__text-content', '.chat-message__text-content'],
    input: ['.chat-box__chat-textarea', '[contenteditable="true"][aria-label*="chat" i]', 'textarea[aria-label*="chat" i]'],
    send: ['button.chat-box__send-btn', 'button[aria-label="send"]'],
  },
  participants: { count: ['.footer-button__number-counter'] },
  leave: {
    button: ['.footer__leave-btn', 'button[aria-label="Leave"]'],
    confirm: ['.leave-meeting-options__btn', 'button:has-text("Leave Meeting")'],
  },
};

export const zoomAdapter: MeetingAdapter = {
  platform: 'zoom',
  joinUrl: (url) => {
    const parsed = parseMeetingUrl(url);
    return parsed && parsed.platform === 'zoom' ? zoomWebClientUrl(parsed) : url;
  },
  selectorSets: [ZOOM_WC_2026_11],
};
