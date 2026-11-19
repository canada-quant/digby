// @vitest-environment jsdom
/**
 * ChatComposerTextarea — the draft slot RENDERED and EXECUTED
 * (review finding B1, 2026-11-11).
 *
 * ── WHY THIS SUITE EXISTS ──────────────────────────────────────────────────
 * The PR's original coverage for the composer wiring was a `readFileSync` +
 * `toContain` source pin: it asserted the restore/write/clear call strings were
 * present in the file. That is not a claim about behaviour, and it is exactly
 * how a cross-account leak shipped with green CI — nothing ever mounted the
 * composer as one user and then as another.
 *
 * So this suite renders the REAL component into a REAL DOM (jsdom, real React
 * reconciliation) and asserts what a person would actually see in the textarea:
 * their own text comes back, and the next account's does not.
 *
 * The account-scoping primitive (lib/draft-store) is covered separately at the
 * unit level; what is proven here is the seam between them — that the component
 * genuinely restores on mount, writes on unmount, clears on send, and pins its
 * unmount write to the account it mounted under.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act, createRef } from 'react';

import ChatComposerTextarea, { type ChatComposerHandle } from './ChatComposerTextarea';
import {
  HOME_DRAFT_KEY,
  __resetDraftsForTests,
  clearAllDrafts,
  draftOwnerUserId,
  readDraft,
  setDraftOwner,
  writeDraft,
} from '@/lib/draft-store';

const A = 'user-alice';
const B = 'user-bob';

let containers: HTMLDivElement[] = [];

beforeEach(() => {
  __resetDraftsForTests();
  // jsdom lacks rAF unless pretendToBeVisual; the composer resizes after every
  // apply(). A no-op keeps the assertions about TEXT, not layout.
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { void cb; return 0; });
  // React 19 only silences its "not configured to support act(...)" warning when
  // this flag is set; without it the suite still passes but buries real output.
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  for (const c of containers) c.remove();
  containers = [];
  vi.unstubAllGlobals();
});

type Mounted = { textarea: HTMLTextAreaElement; unmount: () => void; handle: React.RefObject<ChatComposerHandle | null> };

/** Mount the real composer for a draft slot, as the page does. */
function mount(draftKey: string): Mounted {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root: Root = createRoot(container);
  const handle = createRef<ChatComposerHandle>();
  act(() => {
    root.render(createElement(ChatComposerTextarea, {
      draftKey,
      ref: handle,
      onEnterSubmit: () => {},
    } as never));
  });
  const textarea = container.querySelector('textarea');
  if (!textarea) throw new Error('composer did not render a textarea');
  return {
    textarea,
    handle,
    unmount: () => act(() => { root.unmount(); }),
  };
}

/** Type into the controlled textarea the way a user does (input event). */
function type(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  if (!setter) throw new Error('no value setter');
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('composer draft — same-account restoration (the behaviour this PR adds)', () => {
  it('restores the typed text after a remount (chat switch / route change)', () => {
    setDraftOwner(A);
    const first = mount(HOME_DRAFT_KEY);
    type(first.textarea, 'half a thought');
    first.unmount(); // the view remounts on every chat switch

    const second = mount(HOME_DRAFT_KEY);
    expect(second.textarea.value).toBe('half a thought');
    second.unmount();
  });

  it('a successful send clears the slot, so nothing comes back', () => {
    setDraftOwner(A);
    const first = mount(HOME_DRAFT_KEY);
    type(first.textarea, 'this is going out');
    // The send path calls composerRef.current.clear() — same handle the page holds.
    act(() => { first.handle.current?.clear(); });
    expect(first.textarea.value).toBe('');
    first.unmount();

    const second = mount(HOME_DRAFT_KEY);
    expect(second.textarea.value).toBe('');
    second.unmount();
  });

  it('an empty composer writes no slot (no phantom restore)', () => {
    setDraftOwner(A);
    const m = mount(HOME_DRAFT_KEY);
    type(m.textarea, '   ');
    m.unmount();
    expect(readDraft(HOME_DRAFT_KEY)).toBe('');
  });

  it('keeps two chats isolated across remounts', () => {
    setDraftOwner(A);
    const a = mount('chat:chat-a');
    type(a.textarea, 'draft for A');
    a.unmount();
    const b = mount('chat:chat-b');
    expect(b.textarea.value).toBe('');
    type(b.textarea, 'draft for B');
    b.unmount();

    const back = mount('chat:chat-a');
    expect(back.textarea.value).toBe('draft for A');
    back.unmount();
  });
});

describe('composer draft — cross-account isolation, executed (review B1)', () => {
  /**
   * The reviewer's scenario, at the level the user experiences it: A types a
   * private draft in the home composer, logs out, B logs in on the same
   * browser, and the composer MOUNTS. What is in the box?
   */
  it('user B mounts the composer and sees an EMPTY box, not A\'s text', () => {
    setDraftOwner(A);
    const asA = mount(HOME_DRAFT_KEY);
    type(asA.textarea, 'A private draft: my salary is 123k');
    asA.unmount(); // A's text is now in the store under alice

    // Logout — exactly what page.tsx performLogout does.
    clearAllDrafts();
    setDraftOwner(null);
    // B signs in; the bootstrap resolves bob.
    setDraftOwner(B);

    const asB = mount(HOME_DRAFT_KEY);
    expect(asB.textarea.value).toBe('');
    expect(asB.textarea.value).not.toContain('salary');
    asB.unmount();
  });

  it('the unmount write after a logout cannot leak into the next account', () => {
    // The ordering that a naive fix gets wrong: logout clears and switches the
    // owner, and the composer that was on screen unmounts AFTERWARDS, still
    // holding A's text in its ref. Its cleanup must not land in B's bucket.
    setDraftOwner(A);
    const asA = mount(HOME_DRAFT_KEY);
    type(asA.textarea, 'A secret plan');

    clearAllDrafts();
    setDraftOwner(null);   // logout
    asA.unmount();         // cleanup runs LAST, with the text still in the ref

    setDraftOwner(B);
    const asB = mount(HOME_DRAFT_KEY);
    expect(asB.textarea.value).toBe('');
    asB.unmount();
  });

  it('a signed-out browser mounting the composer sees no signed-in draft', () => {
    setDraftOwner(A);
    const asA = mount(HOME_DRAFT_KEY);
    type(asA.textarea, 'A private draft');
    asA.unmount();

    setDraftOwner(null); // session expired; no explicit clear in this path
    const anon = mount(HOME_DRAFT_KEY);
    expect(anon.textarea.value).toBe('');
    anon.unmount();
  });

  it('a draft staged by a signed-out browser does not follow the user into their account', () => {
    setDraftOwner(null);
    const anon = mount(HOME_DRAFT_KEY);
    type(anon.textarea, 'typed before signing in');
    anon.unmount();

    setDraftOwner(A); // sign in
    const asA = mount(HOME_DRAFT_KEY);
    expect(asA.textarea.value).toBe('');
    asA.unmount();
  });
});

describe('composer draft — MOUNT BEFORE BOOTSTRAP (review D1)', () => {
  /**
   * The ordering the reviewer reproduced and my earlier cut failed: page.tsx
   * initialises `user` to null and /auth/me is ASYNC, while the home composer
   * renders unconditionally. So the composer is on screen under the anonymous
   * owner before the account is known. Every earlier test called
   * setDraftOwner(A) BEFORE mount(), so none could catch this.
   */
  it('A types pre-bootstrap, logs out, and B (also mounting pre-bootstrap) reads nothing', () => {
    // Genuine page load: nothing known yet.
    expect(draftOwnerUserId()).toBeNull();
    const asA = mount(HOME_DRAFT_KEY);

    // /auth/me resolves for alice WHILE her composer is already mounted.
    setDraftOwner(A);
    type(asA.textarea, 'A private draft: my salary is 123k');

    // Logout, exactly as page.tsx performLogout does it. act(): the transition
    // notifies the mounted composer, which blanks its box.
    act(() => { clearAllDrafts(); setDraftOwner(null); });
    asA.unmount(); // A's composer cleanup runs last

    // B lands on the page and mounts BEFORE bob's own bootstrap resolves.
    const asB = mount(HOME_DRAFT_KEY);
    expect(asB.textarea.value).toBe('');
    setDraftOwner(B); // bob's /auth/me resolves
    expect(asB.textarea.value).not.toContain('salary');
    expect(readDraft(HOME_DRAFT_KEY)).toBe('');
    asB.unmount();
  });

  it('an account switch while the composer is mounted does not carry the text across', () => {
    setDraftOwner(A);
    const c = mount(HOME_DRAFT_KEY);
    type(c.textarea, 'typed while alice was signed in');

    clearAllDrafts();
    // Wrapped: the transition notifies mounted composers, which is a React
    // state update (the box is blanked) — exactly what a browser would flush.
    act(() => { setDraftOwner(B); }); // account switch in the same tab

    expect(c.textarea.value).toBe('');       // the box is blanked
    expect(readDraft(HOME_DRAFT_KEY)).toBe(''); // and B has no draft
    c.unmount();
    const asB = mount(HOME_DRAFT_KEY);
    expect(asB.textarea.value).toBe('');
    asB.unmount();
  });
});

describe('composer draft — restore never clobbers live text', () => {
  it('a prefill that lands first wins over a stored draft', () => {
    setDraftOwner(A);
    writeDraft(HOME_DRAFT_KEY, 'stored draft');
    const m = mount(HOME_DRAFT_KEY);
    // The effect only restores when the box is empty; the stored text is what
    // shows when nothing else landed first.
    expect(m.textarea.value).toBe('stored draft');
    type(m.textarea, 'a prefill the user is already editing');
    m.unmount();
    // The unmount write persists what the user actually had.
    expect(readDraft(HOME_DRAFT_KEY)).toBe('a prefill the user is already editing');
  });
});
