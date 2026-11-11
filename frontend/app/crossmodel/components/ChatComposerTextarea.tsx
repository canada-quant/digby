'use client';

import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';

import { SW_RELOAD_EVENT, stashDraft, takeStashedDraft } from '@/lib/sw-update-draft';
import { enterKeySubmits, isTouchPrimary } from '@/lib/composer-enter';
import { clearDraft, draftOwnerUserId, onDraftOwnerChange, readDraft, writeDraft } from '@/lib/draft-store';

export interface ChatComposerHandle {
  getValue: () => string;
  setValue: (v: string) => void;
  clear: () => void;
  focus: () => void;
}

interface ChatComposerTextareaProps {
  /** Parent's textarea ref — also attached to the inner <textarea> so existing focus() calls keep working. */
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  placeholder?: string;
  className?: string;
  /** Called to submit the message — Cmd/Ctrl+Enter always, or plain Enter on
      desktop (see submitOnEnter default). (Plain Enter inserts a newline on
      touch-primary devices, iMessage-style.) */
  onEnterSubmit: () => void;
  /**
   * Enter-key semantics override. DEFAULT (undefined) is device-aware
   * (ticket 67fc53a7): desktop submits on plain Enter (Shift+Enter = newline);
   * touch-primary devices insert a newline (send via the button), iMessage-style.
   * Cmd/Ctrl+Enter always submits regardless.
   */
  submitOnEnter?: boolean;
  /**
   * Fired ONLY when the empty/non-empty state flips — lets the parent toggle the Send button's
   * disabled state without re-rendering on every keystroke.
   */
  onEmptyChange?: (isEmpty: boolean) => void;
  onPaste?: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  /**
   * Draft slot (audit 2026-11-10, frontend-chat-ux #1): the parent keys this
   * composer to a CONVERSATION (lib/draft-store's chatDraftKey / home slot).
   * The draft is restored from the store on mount and written back on unmount
   * (a chat switch or a route change remounts the whole chat view), so text
   * typed here survives both. Omit to keep the old ephemeral behaviour.
   */
  draftKey?: string;
}

/**
 * The chat draft text lives HERE, not in the giant page component. Typing therefore only re-renders
 * this tiny component instead of the entire ~5,500-line page (which, with a canvas open, meant
 * re-parsing the whole canvas on every keystroke). The parent reads/writes the text via the
 * imperative handle (getValue/setValue/clear/focus); it only re-renders on empty↔non-empty
 * transitions (via onEmptyChange), never on every keystroke.
 */
const ChatComposerTextarea = memo(
  forwardRef<ChatComposerHandle, ChatComposerTextareaProps>(function ChatComposerTextarea(
    { textareaRef, placeholder, className, onEnterSubmit, onEmptyChange, onPaste, submitOnEnter, draftKey },
    ref,
  ) {
    const [text, setText] = useState('');
    const innerRef = useRef<HTMLTextAreaElement | null>(null);
    const wasEmpty = useRef(true);
    // 2026-06-11: Use a ref to always track the current value, even after unmount.
    // Previously getValue() fell back to stale `text` state when innerRef.current was null
    // (e.g. during navigation), which could cause stale message content to be sent.
    const textRef = useRef('');
    // Draft slot for the persist-on-unmount effect. A ref (not the prop) so a
    // key change's cleanup writes the text to the slot it was typed under.
    const draftKeyRef = useRef(draftKey);

    const resize = useCallback(() => {
      const el = innerRef.current;
      if (!el) return;
      // Auto-grow measurement WITHOUT moving the page (owner recording
      // 2026-09-18, "the whole UI shifts with each letter"): collapsing to
      // `auto` to read scrollHeight forces a synchronous layout in which the
      // textarea is ONE line tall. The composer sits under a flex-1 transcript
      // scroller, so in that layout the scroller grows by the lost lines and
      // the browser CLAMPS its scrollTop right there — restoring the height a
      // statement later does not restore the offset, so the bottom-pinned
      // transcript painted ~20px lower on every keystroke until the next
      // stream chunk re-pinned it (a one-frame jump of the whole chat above the
      // pill; frame analysis: +20px on the keystroke frame, −20px the next).
      // Holding the enclosing <form> at its current height for the duration of
      // the measurement keeps the scroller's size (and its scroll offset)
      // untouched; the lock lifts before the next layout so a genuine line
      // gain/loss still resizes the composer normally.
      const lock = el.form;
      const prevMinHeight = lock ? lock.style.minHeight : '';
      if (lock) lock.style.minHeight = `${lock.offsetHeight}px`;
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
      if (lock) lock.style.minHeight = prevMinHeight;
    }, []);

    const apply = useCallback((v: string) => {
      setText(v);
      textRef.current = v;
      const empty = !v.trim();
      if (empty !== wasEmpty.current) {
        wasEmpty.current = empty;
        // Defer parent notification to the next microtask — calling onEmptyChange synchronously
        // during apply() (which is called from setValue → useImperativeHandle) can trigger a
        // parent re-render while this child is still rendering, violating React's rules and
        // potentially causing stale-state issues in the parent component.
        queueMicrotask(() => onEmptyChange?.(empty));
      }
      // Resize after the new value is painted.
      requestAnimationFrame(resize);
    }, [onEmptyChange, resize]);

    useImperativeHandle(ref, () => ({
      // Prefer the live DOM value (always in sync with what's displayed); fall back to ref.
      // 2026-06-11: Changed fallback from `text` (state, stale after unmount) to `textRef.current`
      // (ref, always up-to-date) to prevent stale content being sent after navigation.
      getValue: () => innerRef.current?.value ?? textRef.current,
      // 2026-06-10: Guard against undefined — callers that bypass the page.tsx shim
      // (which has `next ?? ''`) could pass undefined directly, displaying 'undefined'.
      // 2026-06-23: Tightened from `v ?? ''` to a typeof check. `?? ''` only catches
      // null/undefined; a non-string (number, object from a malformed caller) would still
      // be set and React would stringify it into the textarea. Coerce anything non-string
      // to ''.
      // 2026-06-28: Also strip a value that is EXACTLY the literal string "undefined"/
      // "null". setValue is the programmatic path (follow-up button clicks, draft
      // restore, prefill) — NOT user typing, which flows through the textarea's onChange.
      // So a whole-value "undefined"/"null" here is a `String(undefinedVar)`
      // stringification bug upstream, not a user genuinely typing the word (which would
      // arrive via onChange and is untouched). Re-ask analysis showed users seeing
      // "undefined" in their own chat bubble (chats 5b669c92). Exact-match only — the
      // word inside a longer message ("what does undefined mean") is preserved.
      // 2026-06-30: Also strip the literal "[object Object]". A caller that passes a
      // non-string reaches the typeof guard above, but a caller that String()-ifies an
      // object FIRST (e.g. a template literal `${obj}` or `String(obj)` in a follow-up
      // handler) arrives here as the already-stringified "[object Object]" — a real
      // string, so it slips past the typeof check. Like "undefined"/"null", a whole-value
      // "[object Object]" is always an upstream stringification bug, never something a
      // user types, so blank it rather than display it.
      setValue: (v: string) => {
        if (typeof v !== 'string') return apply('');
        const t = v.trim();
        return apply(t === 'undefined' || t === 'null' || t === '[object Object]' ? '' : v);
      },
      // A real send clears the slot too: if the user switches away before the
      // unmount write lands there is nothing to restore (a send failure
      // re-stages the text itself — CodeSessionView's catch).
      clear: () => { apply(''); clearDraft(draftKeyRef.current); },
      focus: () => innerRef.current?.focus(),
    }), [apply]);

    // SW-update draft preservation (P5): UpdateNotification force-reloads the
    // page when a new service worker lands. Just before reloading it
    // dispatches SW_RELOAD_EVENT; any mounted composer stashes its non-empty
    // draft to sessionStorage (keyed by pathname), and the next composer to
    // mount on that page restores it — the forced reload no longer discards
    // what the user was typing. Restore is one-shot + freshness-bounded (see
    // lib/sw-update-draft.ts) and never clobbers text already present.
    useEffect(() => {
      let restored: string | null = null;
      try {
        restored = takeStashedDraft(window.location.pathname, window.sessionStorage);
      } catch { /* sessionStorage unavailable — nothing to restore */ }
      if (restored && !textRef.current.trim()) apply(restored);
      const stash = () => {
        try {
          stashDraft(window.location.pathname, innerRef.current?.value ?? textRef.current, window.sessionStorage);
        } catch { /* unavailable — the draft is lost on reload, as before P5 */ }
      };
      window.addEventListener(SW_RELOAD_EVENT, stash);
      return () => window.removeEventListener(SW_RELOAD_EVENT, stash);
    }, [apply]);

    // Per-conversation draft (audit 2026-11-10, frontend-chat-ux #1): restore
    // the slot for THIS chat on mount, write the text back on unmount. The
    // effect depends ONLY on the key — the host's onEmptyChange is an inline
    // arrow, so `apply` gets a new identity every render, and depending on it
    // would persist+re-read the draft on every keystroke.
    //
    // Account scoping (review B1, 2026-11-11): the OWNER is captured here too,
    // and the unmount write is pinned to it. Logging out clears the store and
    // switches the owner, and THIS composer's cleanup then runs — pinned, it
    // re-writes into the (now empty) previous owner's namespace, which nothing
    // will ever read, instead of dropping the text into the anonymous bucket
    // the next person on this browser is about to use.
    const applyRef = useRef(apply);
    useEffect(() => { applyRef.current = apply; }, [apply]);
    useEffect(() => {
      draftKeyRef.current = draftKey;
      const stored = readDraft(draftKey);
      // Never clobber text already present (a prefill, the SW stash, or an
      // imperative setValue that landed first).
      if (stored && !textRef.current.trim()) applyRef.current(stored);
      return () => { writeDraft(draftKey, textRef.current, draftOwnerUserId()); };
    }, [draftKey]);

    // ACCOUNT TRANSITIONS WHILE MOUNTED (review D1, 2026-11-11).
    //
    // Pinning only the UNMOUNT write is not enough, and the earlier attempt here
    // was a real regression: the home composer renders BEFORE /auth/me resolves,
    // so a mount-time owner capture is `null` on every genuine page load. Logout
    // then cleared the store and the unmount cleanup re-wrote the text into the
    // ANONYMOUS bucket — which is exactly the bucket the next person on this
    // browser reads. Every test called setDraftOwner() before mounting, so none
    // could see it.
    //
    // React runs a transition's setState AFTER the store has already switched
    // owners, so this cannot be solved by re-reading the owner in cleanup. It is
    // solved by reacting to the transition itself: flush what was typed into the
    // OUTGOING account's namespace, then blank the box so nothing is left in
    // memory to be written anywhere later. The store clears right after, so the
    // flushed text does not outlive the account either.
    useEffect(() => onDraftOwnerChange((prev) => {
      if (textRef.current.trim()) writeDraft(draftKeyRef.current, textRef.current, prev);
      if (textRef.current) applyRef.current('');
    }), []);

    const attachRef = useCallback((el: HTMLTextAreaElement | null) => {
      innerRef.current = el;
      if (textareaRef) {
        (textareaRef as React.MutableRefObject<HTMLTextAreaElement | null>).current = el;
      }
    }, [textareaRef]);

    return (
      <textarea
        ref={attachRef}
        value={text}
        onChange={(e) => apply(e.target.value)}
        placeholder={placeholder}
        rows={1}
        className={className}
        onPaste={onPaste}
        onKeyDown={(e) => {
          // 2026-09-14 (ticket 67fc53a7, owner report): Enter semantics are
          // DEVICE-AWARE — desktop: plain Enter submits, Shift+Enter newline;
          // touch-primary: Enter inserts a newline, iMessage-style (send via
          // the Send button). Cmd/Ctrl+Enter always submits. The decision
          // lives in lib/composer-enter (pure + unit-tested); isTouchPrimary()
          // is read at keypress time, so there is no SSR/hydration skew.
          // (History: 41c534372 forced Enter=newline on ALL devices — correct
          // on mobile, the desktop regression this fixes.)
          if (enterKeySubmits(e, submitOnEnter, isTouchPrimary())) {
            e.preventDefault();
            onEnterSubmit();
          }
        }}
      />
    );
  }),
);

export default ChatComposerTextarea;
