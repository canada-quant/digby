/**
 * SUP-4 — the shape of a per-platform meeting ADAPTER.
 *
 * An adapter is DATA, not code: the CSS selectors and text markers that find
 * each part of a meeting client's page (the pre-join screen, the lobby, the
 * in-call controls, the captions region, the chat panel, the end screens).
 * One generic driver (../session.ts + ../page-scripts.ts) runs every platform
 * from these, so a platform UI change is a selector edit in ONE small file.
 *
 * VERSIONED SELECTOR SETS. Each adapter carries a list of sets, newest first,
 * each with a `version` ("meet/2026-11") and a `fingerprint` (selectors only
 * that UI generation has). The driver probes the page and uses the first set
 * whose fingerprint matches (else the newest), reports which one it picked as
 * a `notice` event, and keeps probing while the page changes (pre-join and
 * in-call screens differ). To support a new UI: add a set at the TOP with its
 * own fingerprint and keep the old one until the old UI is gone — both keep
 * working meanwhile. Every selector field is a LIST tried in order, so a set
 * can also carry an alternate for a small change without a new version.
 *
 * Text markers are case-insensitive regular-expression sources matched
 * against the page's visible text (document.body.innerText).
 */

export interface Marker {
  /** CSS selector that must be present (and visible). */
  selector?: string;
  /** Regex source matched (case-insensitive) against the page's visible text. */
  text?: string;
}

export interface SelectorSet {
  /** e.g. "meet/2026-11". Reported back to the backend in a notice. */
  version: string;
  /** Present only in this UI generation — how the driver picks the set. */
  fingerprint: string[];
  prejoin: {
    /** Launcher pages ("Continue on this browser", "Join from your browser"). */
    continueInBrowser: string[];
    /** Dialogs to dismiss: no mic/camera prompts, cookie banners, tips. */
    dismiss: string[];
    nameInput: string[];
    /** Buttons that turn the microphone OFF — clicked only while it is on. */
    micOff: string[];
    cameraOff: string[];
    /** "Ask to join" / "Join now" / "Join". */
    join: string[];
  };
  states: {
    /** Waiting to be let in. */
    lobby: Marker[];
    /** Only present once in the call (the leave button, the call toolbar). */
    admitted: string[];
    /** The host said no, or nobody answered. */
    denied: Marker[];
    /** The meeting is over. */
    ended: Marker[];
    /** Someone removed the guest. */
    removed: Marker[];
    /** The meeting only admits signed-in accounts (or a guest is not allowed). */
    signInRequired: Marker[];
  };
  captions: {
    /** Single buttons that turn live captions on. */
    toggle: string[];
    /** Click sequences (menus) that turn them on, tried after `toggle`. */
    toggleSequences: string[][];
    /** Keyboard shortcuts that toggle captions. */
    toggleKeys: string[];
    /** The live captions region. */
    region: string[];
    /** One caption block inside the region. */
    entry: string[];
    /** The speaker name inside an entry. */
    speaker: string[];
    /** The caption text inside an entry. */
    text: string[];
    /** Who is speaking now, for clients whose captions carry no name. */
    activeSpeaker: string[];
  };
  chat: {
    /** Buttons that open the chat panel. */
    open: string[];
    /** The open panel (its presence means the chat is open). */
    panel: string[];
    /** One message in the panel. */
    message: string[];
    sender: string[];
    body: string[];
    /** The message composer (textarea or contenteditable). */
    input: string[];
    /** The send button (Enter is used when none matches). */
    send: string[];
  };
  participants: {
    /** An element whose text, aria-label or data-count carries the participant count. */
    count: string[];
  };
  leave: {
    button: string[];
    /** A confirm step after clicking leave ("Leave meeting"). */
    confirm: string[];
  };
}

export interface MeetingAdapter {
  platform: 'meet' | 'zoom' | 'teams';
  /** The page to open for a (normalised) join link. */
  joinUrl(url: string): string;
  /** Newest first. */
  selectorSets: SelectorSet[];
}
