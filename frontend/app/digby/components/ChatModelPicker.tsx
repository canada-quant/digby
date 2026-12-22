'use client';

/**
 * ChatModelPicker (CHAT-3) — the per-chat model override, beside the composer.
 *
 * The database has stored a per-chat lead pick since WI-O #4c
 * (crossmodel_chats.leadModel — "answer as Digby on THIS model in this chat"),
 * but only agents could set it (the set_chat_mode tool). This is the human
 * control: a compact native <select> in the composer's left actions that
 * self-loads GET /chats/:id/lead-model and saves with the existing
 * PUT /chats/:id { leadModel } (null = back to Default, the instance's Digby
 * seat — exactly the pre-CHAT-3 behaviour).
 *
 * The options are the SERVER's list: exactly the picks the write gate accepts
 * for this user, with the instance's model policy applied (MODEL_PROFILE=
 * sovereign offers only self-hosted endpoints; FRONTIER_SEATS_REFUSE=1 drops
 * frontier-class ones). Nothing here invents a model list.
 *
 * Renders nothing when there is nothing honest to show: the minimal view (the
 * server withholds model ids from that viewer — view/minimal-view.ts), a chat
 * the server says takes no per-chat lead (supervisor / coding session), a
 * failed read, or an instance with no choice to offer. A stored pick the
 * instance no longer offers stays visible as "(unavailable)" so it can be
 * cleared. In ghost mode the private endpoint answers whatever the pick — the
 * control dims and says so (the pick is kept for when ghost mode is off).
 *
 * Never `disabled` (the GhostComposerToggle rule: a disabled control swallows
 * its tooltip); a save in flight shows the new value optimistically and
 * reverts with the server's message on a refusal.
 */

import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Cpu } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { digbyApi, type ChatLeadModelView } from '@/lib/api/digby';
import { displayModelId } from '@/lib/model-alias';
import { useMinimalView } from '@/lib/view-mode';

type AvailableView = Extract<ChatLeadModelView, { available: true }>;

export const CHAT_MODEL_PICKER_LABEL = 'Model for this chat';
export const CHAT_MODEL_PICKER_GHOST_NOTE = 'Ghost mode is on — this chat answers on the admin’s private endpoint. Your pick applies when ghost mode is off.';

/** The display name for a spec: the option's own name, else the (alias-normalized) raw spec. */
function nameFor(view: AvailableView, spec: string): string {
  return view.options.find(o => o.spec === spec)?.name ?? displayModelId(spec);
}

export default function ChatModelPicker({ chatId, ghost }: {
  /** The open chat (the viewer's own plain chat — the host decides eligibility). */
  chatId: string;
  /** The chat's live ghost posture from the host (wins over the read's snapshot). */
  ghost?: boolean;
}) {
  const minimal = useMinimalView();
  const [view, setView] = useState<AvailableView | null>(null);
  /** The value being saved (optimistic); null = none in flight. */
  const [pending, setPending] = useState<string | null>(null);
  const chatIdRef = useRef(chatId);

  useEffect(() => {
    chatIdRef.current = chatId;
    setView(null);
    setPending(null);
    if (minimal) return;
    let alive = true;
    digbyApi.getChatLeadModel(chatId)
      .then((v) => { if (alive) setView(v && v.available ? v : null); })
      .catch(() => { if (alive) setView(null); }); // an older backend has no route — no picker
    return () => { alive = false; };
  }, [chatId, minimal]);

  if (minimal || !view) return null;
  const current = view.current ?? '';
  const currentOffered = !current || view.options.some(o => o.spec === current);
  // Nothing to choose between: no option beyond Default and no stored pick to clear.
  if (view.options.length === 0 && !current) return null;

  const ghostOn = ghost ?? view.ghostMode;
  const value = pending ?? current;
  const defaultHint = view.seat ? `Default — the instance's Digby seat (${nameFor(view, view.seat)})` : "Default — the instance's Digby seat";
  const title = ghostOn ? CHAT_MODEL_PICKER_GHOST_NOTE : `${CHAT_MODEL_PICKER_LABEL}: ${value ? nameFor(view, value) : defaultHint}`;

  const save = async (next: string) => {
    if (pending !== null || next === current) return;
    const forChat = chatId;
    setPending(next);
    try {
      const saved: any = await digbyApi.updateChat(forChat, { leadModel: next || null });
      if (chatIdRef.current !== forChat) return; // the composer moved on — never paint another chat
      const stored = saved && 'leadModel' in saved ? (saved.leadModel ?? null) : (next || null);
      setView(v => (v ? { ...v, current: stored } : v));
      toast.success(stored ? `This chat now answers on ${nameFor(view, stored)}` : 'This chat is back on the default model');
    } catch (err: any) {
      if (chatIdRef.current === forChat) toast.error(err?.response?.data?.error || err?.response?.data?.message || err?.message || 'Could not change the model');
    } finally {
      if (chatIdRef.current === forChat) setPending(null);
    }
  };

  const selectedLabel = value
    ? (currentOffered ? nameFor(view, value) : `${displayModelId(value)} (unavailable)`)
    : 'Default';

  return (
    <span
      className={cn(
        'relative inline-flex h-[34px] max-w-[11rem] min-w-0 items-center gap-1.5 rounded-full px-2.5 text-[13px] text-ink-2 transition-colors duration-150 hover:bg-hover focus-within:ring-1 focus-within:ring-ring',
        ghostOn && 'opacity-60',
      )}
      title={title}
    >
      <Cpu className="pointer-events-none size-[15px] shrink-0 text-ink-2" strokeWidth={1.75} aria-hidden="true" />
      <span className="pointer-events-none truncate">{selectedLabel}</span>
      <ChevronDown className="pointer-events-none size-3.5 shrink-0 text-ink-3" strokeWidth={1.75} aria-hidden="true" />
      <select
        aria-label={CHAT_MODEL_PICKER_LABEL}
        aria-busy={pending !== null || undefined}
        data-testid="chat-model-picker"
        data-ghost-on={ghostOn ? 'true' : 'false'}
        value={value}
        onChange={(e) => void save(e.target.value)}
        className="absolute inset-0 h-full w-full cursor-pointer appearance-none opacity-0 focus:outline-none touch-manipulation"
      >
        <option value="">Default</option>
        {!currentOffered && <option value={current}>{`${displayModelId(current)} (unavailable)`}</option>}
        {view.options.map(o => <option key={o.spec} value={o.spec}>{o.name}</option>)}
      </select>
    </span>
  );
}
