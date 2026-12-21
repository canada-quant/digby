'use client';

import { forwardRef, memo, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { SW_RELOAD_EVENT, stashDraft, takeStashedDraft } from '@/lib/sw-update-draft';
import { enterKeySubmits, isTouchPrimary } from '@/lib/composer-enter';
import { clearDraft, draftOwnerUserId, onDraftOwnerChange, readDraft, writeDraft } from '@/lib/draft-store';
import {
  BUILTIN_SLASH_COMMANDS,
  filterSlashCommands,
  findPlaceholders,
  insertPromptBody,
  mergeSlashCommands,
  nextPlaceholder,
  slashQuery,
  type BuiltinSlashCommand,
} from '@/lib/saved-prompts';
import { useSavedPrompts } from '@/lib/saved-prompts-store';
import { resolveMcpPromptBody, useMcpSlashPrompts } from '@/lib/mcp-prompts-store';
import SlashCommandMenu, { slashOptionId } from './SlashCommandMenu';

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
  /**
   * Saved prompts as slash commands (CHAT-9). When true, typing "/" at the
   * very start of the box opens a picker of the user's saved prompts (plus any
   * built-in commands): type to filter, ↑/↓ to move, Enter or Tab to insert,
   * Esc to close. Choosing one INSERTS its text — it never sends. The first
   * `{{placeholder}}` in it is then selected so typing replaces it; Tab jumps
   * to the next one, Esc finishes. Hosts pass true only for a signed-in adult
   * (never guests, never Digby Kids). Default off: no picker, no fetch.
   */
  slashCommands?: boolean;
  /** Where the picker floats: 'above' the box (a chat, under its transcript) or 'below' (the home hero). */
  slashMenuPlacement?: 'above' | 'below';
  /** Test seam: the built-in registry the picker merges with (default: BUILTIN_SLASH_COMMANDS). */
  slashBuiltins?: readonly BuiltinSlashCommand[];
}

/** The open picker: the query (the text after "/") and the highlighted row. */
interface SlashState { query: string; active: number }

/**
 * The chat draft text lives HERE, not in the giant page component. Typing therefore only re-renders
 * this tiny component instead of the entire ~5,500-line page (which, with a canvas open, meant
 * re-parsing the whole canvas on every keystroke). The parent reads/writes the text via the
 * imperative handle (getValue/setValue/clear/focus); it only re-renders on empty↔non-empty
 * transitions (via onEmptyChange), never on every keystroke.
 */
const ChatComposerTextarea = memo(
  forwardRef<ChatComposerHandle, ChatComposerTextareaProps>(function ChatComposerTextarea(
    {
      textareaRef, placeholder, className, onEnterSubmit, onEmptyChange, onPaste, submitOnEnter, draftKey,
      slashCommands = false, slashMenuPlacement = 'above', slashBuiltins = BUILTIN_SLASH_COMMANDS,
    },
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

    // ── Slash picker + placeholder fill (CHAT-9) ──────────────────────────
    // `slash` is the open picker (null = closed). Esc dismisses it for the
    // current line: it stays closed until the leading "/" is gone, so someone
    // who really means to type "/something" is not nagged. `filling` is the
    // placeholder session after an insert (Tab → next {{placeholder}}).
    const [slash, setSlash] = useState<SlashState | null>(null);
    const [filling, setFilling] = useState(false);
    const slashDismissedRef = useRef(false);
    // Selection to apply once an inserted body has rendered (see the layout effect below).
    const pendingSelectionRef = useRef<{ start: number; end: number } | null>(null);
    const [insertSeq, setInsertSeq] = useState(0);
    const slashListId = useId();
    const fillHintId = useId();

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
      // A programmatic value (prefill, voice, send-failure restore) also ends
      // any slash picker / placeholder fill: it is not the text they were for.
      setValue: (v: string) => {
        setSlash(null);
        setFilling(false);
        if (typeof v !== 'string') return apply('');
        const t = v.trim();
        return apply(t === 'undefined' || t === 'null' || t === '[object Object]' ? '' : v);
      },
      // A real send clears the slot too: if the user switches away before the
      // unmount write lands there is nothing to restore (a send failure
      // re-stages the text itself — CodeSessionView's catch).
      clear: () => { setSlash(null); setFilling(false); apply(''); clearDraft(draftKeyRef.current); },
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

    // ── Slash picker (CHAT-9) ────────────────────────────────────────────
    // The library loads only while the picker is open (lazily, cached — see
    // lib/saved-prompts-store), so a composer nobody types "/" into fetches nothing.
    const slashOpen = slashCommands && slash !== null;
    const library = useSavedPrompts(slashOpen);
    const mcpPrompts = useMcpSlashPrompts(slashOpen);
    const slashItems = useMemo(() => {
      if (!slash) return [];
      const base = mergeSlashCommands(slashBuiltins, library.prompts ?? []);
      if (!mcpPrompts.length) return filterSlashCommands(base, slash.query);
      const taken = new Set(base.map((i) => i.command));
      const extra = mcpPrompts.filter((m) => !taken.has(m.command));
      return filterSlashCommands([...base, ...extra], slash.query);
    }, [slash, slashBuiltins, library.prompts, mcpPrompts]);
    // The highlighted row, never a shadowed one (a saved prompt a built-in overrides).
    const activeIndex = !slash ? -1
      : slashItems[slash.active] && !slashItems[slash.active].shadowed ? slash.active
        : slashItems.findIndex((i) => !i.shadowed);
    const activeItem = activeIndex >= 0 ? slashItems[activeIndex] : null;

    /** Open / filter / close the picker from the text and caret (on input and caret moves). */
    const syncSlash = (value: string, caret: number | null) => {
      if (!slashCommands) return;
      if (!value.startsWith('/')) slashDismissedRef.current = false;
      const query = slashDismissedRef.current ? null : slashQuery(value, caret);
      if (query === null) { setSlash((s) => (s ? null : s)); return; }
      setSlash((s) => (s && s.query === query ? s : { query, active: 0 }));
    };

    const moveActive = (delta: 1 | -1) => {
      const n = slashItems.length;
      let i = activeIndex;
      for (let step = 0; step < n; step++) {
        i = (i + delta + n) % n;
        if (!slashItems[i].shadowed) break;
      }
      setSlash((s) => (s ? { ...s, active: i } : s));
    };

    /** Insert a prompt in place of the "/query" token. Never sends. */
    const pickSlashItem = (index: number) => {
      const item = slashItems[index];
      if (!item || item.shadowed) return;
      const insertResolved = (body: string) => {
        const current = innerRef.current?.value ?? textRef.current;
        const { text: next, bodyEnd } = insertPromptBody(current, body);
        const first = findPlaceholders(next).find((s) => s.end <= bodyEnd);
        pendingSelectionRef.current = first ? { start: first.start, end: first.end } : { start: bodyEnd, end: bodyEnd };
        // A body that itself starts with "/" must not reopen the picker on itself.
        slashDismissedRef.current = next.startsWith('/');
        setSlash(null);
        setFilling(!!first);
        setInsertSeq((n) => n + 1);
        apply(next);
      };
      if (item.source === 'mcp') {
        setSlash(null);
        void resolveMcpPromptBody(item).then(insertResolved);
        return;
      }
      insertResolved(item.body);
    };

    // After an insert renders: put the caret (or the first placeholder's
    // selection) where it belongs, then tell native 'input' listeners (the
    // hosts' near-limit counters) that the text changed — React's controlled
    // update fires no event of its own, and the dispatch does not re-enter
    // onChange (React's value tracker already holds this value).
    useLayoutEffect(() => {
      const sel = pendingSelectionRef.current;
      const el = innerRef.current;
      if (!sel || !el) return;
      pendingSelectionRef.current = null;
      el.focus();
      el.setSelectionRange(sel.start, sel.end);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, [insertSeq]);

    // Keep the highlighted row in view as ↑/↓ move through a long library.
    useEffect(() => {
      if (!slashOpen || activeIndex < 0) return;
      const el = typeof document !== 'undefined' ? document.getElementById(slashOptionId(slashListId, activeIndex)) : null;
      el?.scrollIntoView?.({ block: 'nearest' });
    }, [slashOpen, activeIndex, slashListId]);

    // The placeholder session ends by itself once nothing is left to fill.
    const placeholdersLeft = filling ? findPlaceholders(text).length : 0;
    const fillActive = filling && placeholdersLeft > 0;
    useEffect(() => {
      if (filling && placeholdersLeft === 0) setFilling(false);
    }, [filling, placeholdersLeft]);

    const plainKey = (e: React.KeyboardEvent) => !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey;

    const textareaEl = (
      <textarea
        ref={attachRef}
        value={text}
        onChange={(e) => { apply(e.target.value); syncSlash(e.target.value, e.target.selectionStart); }}
        onSelect={slashCommands ? (e) => syncSlash(e.currentTarget.value, e.currentTarget.selectionStart) : undefined}
        placeholder={placeholder}
        rows={1}
        className={className}
        onPaste={onPaste}
        {...(slashCommands ? {
          'aria-autocomplete': 'list' as const,
          'aria-controls': slashOpen && slashItems.length > 0 ? slashListId : undefined,
          'aria-activedescendant': slashOpen && activeIndex >= 0 ? slashOptionId(slashListId, activeIndex) : undefined,
          'aria-describedby': fillActive ? fillHintId : undefined,
        } : {})}
        onKeyDown={(e) => {
          // CHAT-9: the open slash picker owns ↑/↓, Enter/Tab (insert) and Esc.
          // Enter with nothing to choose falls through to the normal submit.
          if (slashOpen && !e.nativeEvent.isComposing) {
            if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && activeIndex >= 0) {
              e.preventDefault();
              moveActive(e.key === 'ArrowDown' ? 1 : -1);
              return;
            }
            if ((e.key === 'Enter' || e.key === 'Tab') && plainKey(e) && activeItem) {
              e.preventDefault();
              pickSlashItem(activeIndex);
              return;
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              slashDismissedRef.current = true;
              setSlash(null);
              return;
            }
          }
          // CHAT-9: after an insert, Tab selects the next {{placeholder}};
          // Esc ends the session (Tab is ordinary focus movement again).
          if (fillActive && !e.nativeEvent.isComposing) {
            if (e.key === 'Tab' && plainKey(e)) {
              const el = e.currentTarget;
              const span = nextPlaceholder(el.value, el.selectionEnd ?? 0);
              if (span) {
                e.preventDefault();
                el.setSelectionRange(span.start, span.end);
                return;
              }
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              setFilling(false);
              return;
            }
          }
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

    if (!slashCommands) return textareaEl;
    return (
      <>
        {textareaEl}
        {fillActive && (
          <p id={fillHintId} data-placeholder-hint aria-live="polite" className="px-5 pb-1 text-[12px] text-ink-3">
            {placeholdersLeft === 1 ? '1 placeholder' : `${placeholdersLeft} placeholders`} to fill — type to replace the
            selection, Tab for the next one, Esc when done.
          </p>
        )}
        {slashOpen && slash && (
          <SlashCommandMenu
            listId={slashListId}
            items={slashItems}
            activeIndex={activeIndex}
            query={slash.query}
            status={library.prompts ? 'ready' : library.error ? 'error' : 'loading'}
            libraryEmpty={!!library.prompts && library.prompts.length === 0 && slashBuiltins.length === 0}
            placement={slashMenuPlacement}
            onHover={(index) => setSlash((s) => (s ? { ...s, active: index } : s))}
            onPick={pickSlashItem}
          />
        )}
      </>
    );
  }),
);

export default ChatComposerTextarea;
