/**
 * SUP-4 — Google Meet adapter (meet.google.com/<abc-defg-hij>).
 *
 * Guest flow: the pre-join screen asks for a name ("Your name"), offers the
 * mic / camera toggles and an "Ask to join" button; the guest then waits
 * ("Asking to be let in…") until someone in the call admits it. Meetings set
 * to "only people signed in" show no name field — the driver reports
 * sign_in_required. Captions: the "Turn on captions" button (or the "c"
 * shortcut) shows a region labelled "Captions" with one block per speaker.
 *
 * Selector sets newest first — see ./types.ts for the versioning rules.
 */

import type { MeetingAdapter, SelectorSet } from './types';

/** Meet's current UI (2026-11). Aria labels first: they change far less often than class names. */
const MEET_2026_11: SelectorSet = {
  version: 'meet/2026-11',
  fingerprint: ['button[aria-label="Leave call"]', 'input[aria-label="Your name"]', '[role="region"][aria-label="Captions"]'],
  prejoin: {
    continueInBrowser: [],
    dismiss: [
      'button:has-text("Continue without microphone and camera")',
      'button:has-text("Continue without microphone")',
      'button:has-text("Got it")',
      'button[aria-label="Dismiss"]',
    ],
    nameInput: ['input[aria-label="Your name"]', 'input[placeholder="Your name"]', 'input[autocomplete="name"]'],
    micOff: ['[role="button"][aria-label*="Turn off microphone" i]', 'button[aria-label*="Turn off microphone" i]'],
    cameraOff: ['[role="button"][aria-label*="Turn off camera" i]', 'button[aria-label*="Turn off camera" i]'],
    join: ['button:has-text("Ask to join")', 'button:has-text("Join now")', 'button:has-text("Join anyway")'],
  },
  states: {
    lobby: [
      { text: 'Asking to be let in' },
      { text: "You'll join the call when someone lets you in" },
      { text: 'Please wait until a meeting host brings you into the call' },
    ],
    admitted: ['button[aria-label="Leave call"]', '[role="button"][aria-label="Leave call"]'],
    denied: [
      { text: "You can't join this call" },
      { text: 'denied your request to join' },
      { text: 'No one responded to your request' },
    ],
    ended: [{ text: 'The call has ended' }, { text: 'This call has ended' }, { text: 'You left the meeting' }, { text: 'The meeting has ended' }],
    removed: [{ text: "You've been removed from the meeting" }, { text: 'removed you from the meeting' }],
    signInRequired: [{ text: 'Sign in to join this call' }, { text: 'only people signed in' }, { text: 'Use a Google Account to join' }],
  },
  captions: {
    toggle: ['button[aria-label*="Turn on captions" i]', '[role="button"][aria-label*="Turn on captions" i]'],
    toggleSequences: [['button[aria-label="More options"]', '[role="menuitem"]:has-text("Turn on captions")']],
    toggleKeys: ['c'],
    region: ['[role="region"][aria-label="Captions"]', '[aria-label="Captions"]'],
    entry: ['.nMcdL', ':scope > div > div'],
    speaker: ['.NWpY1d', '.KcIKyf'],
    text: ['.bh44bd', '.ygicle'],
    activeSpeaker: [],
  },
  chat: {
    open: ['button[aria-label*="Chat with everyone" i]', 'button[aria-label*="Open chat" i]'],
    panel: ['[aria-label*="In-call messages" i]', '[aria-label="Chat with everyone"][role="complementary"]', '[data-panel="chat"]'],
    message: ['[data-message-id]', '.Ss4fHf'],
    sender: ['.poVWob', '.HNucUd'],
    body: ['.ptNLrf', '[jsname="dTKtvb"]'],
    input: ['textarea[aria-label*="Send a message" i]', 'textarea[placeholder*="Send a message" i]'],
    send: ['button[aria-label="Send a message"]', 'button[aria-label="Send message"]'],
  },
  participants: {
    count: ['button[aria-label*="Show everyone" i]', 'button[aria-label*="People" i]'],
  },
  leave: {
    button: ['button[aria-label="Leave call"]', '[role="button"][aria-label="Leave call"]'],
    confirm: ['button:has-text("Just leave the call")'],
  },
};

/**
 * The previous Meet UI (2024 "classic": jsname hooks, "Turn on captions (c)"
 * label, captions in a jsname="dsyhDe" container). Kept so a tenant still on
 * it keeps working — the fingerprint picks it only when the 2026 hooks are
 * absent.
 */
const MEET_2024_CLASSIC: SelectorSet = {
  version: 'meet/2024-classic',
  fingerprint: ['input[jsname="YPqjbf"]', 'div[jsname="dsyhDe"]', 'button[jsname="CQylAd"]'],
  prejoin: {
    continueInBrowser: [],
    dismiss: ['button:has-text("Dismiss")', 'button:has-text("Got it")'],
    nameInput: ['input[jsname="YPqjbf"]', 'input[placeholder="Your name"]'],
    micOff: ['div[jsname="hw0c9"][data-is-muted="false"]'],
    cameraOff: ['div[jsname="psRWwc"][data-is-muted="false"]'],
    join: ['button[jsname="Qx7uuf"]', 'button:has-text("Ask to join")'],
  },
  states: {
    lobby: [{ text: 'Asking to be let in' }],
    admitted: ['button[jsname="CQylAd"]'],
    denied: [{ text: "You can't join this call" }, { text: 'denied your request' }],
    ended: [{ text: 'The call has ended' }, { text: 'You left the meeting' }],
    removed: [{ text: 'removed from the meeting' }],
    signInRequired: [{ text: 'Sign in to join' }],
  },
  captions: {
    toggle: ['button[aria-label="Turn on captions (c)"]'],
    toggleSequences: [],
    toggleKeys: ['c'],
    region: ['div[jsname="dsyhDe"]'],
    entry: ['.TBMuR', ':scope > div'],
    speaker: ['.zs7s8d'],
    text: ['.iTTPOb'],
    activeSpeaker: [],
  },
  chat: {
    open: ['button[aria-label="Chat with everyone"]'],
    panel: ['div[jsname="xySENc"]'],
    message: ['div[jsname="Ypafjf"]'],
    sender: ['.YTbUzc'],
    body: ['.oIy2qc'],
    input: ['textarea[name="chatTextInput"]'],
    send: ['button[aria-label="Send a message to everyone"]'],
  },
  participants: { count: ['div[jsname="EydYod"]', '.uGOf1d'] },
  leave: { button: ['button[jsname="CQylAd"]'], confirm: [] },
};

export const meetAdapter: MeetingAdapter = {
  platform: 'meet',
  joinUrl: (url) => url,
  selectorSets: [MEET_2026_11, MEET_2024_CLASSIC],
};
