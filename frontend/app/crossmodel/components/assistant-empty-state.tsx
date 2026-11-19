'use client';

/**
 * CHAT-11 — the empty chat for a chat started with an ASSISTANT: its avatar,
 * name and description, and its conversation starters as buttons (one click
 * sends that starter). Starters are shown as React text, never HTML.
 */

import { MessageSquare } from 'lucide-react';

export interface ChatAssistantInfo {
  id: string;
  name: string;
  emoji: string | null;
  description: string;
  starters: string[];
}

/** The assistant summary a chat read carries (`assistant`), validated; null when absent or malformed. */
export function chatAssistantFrom(chat: unknown): ChatAssistantInfo | null {
  const a = (chat as { assistant?: unknown } | null)?.assistant as Partial<ChatAssistantInfo> | null | undefined;
  if (!a || typeof a !== 'object' || typeof a.id !== 'string' || typeof a.name !== 'string' || !a.name.trim()) return null;
  return {
    id: a.id,
    name: a.name,
    emoji: typeof a.emoji === 'string' && a.emoji.trim() ? a.emoji : null,
    description: typeof a.description === 'string' ? a.description : '',
    starters: Array.isArray(a.starters) ? a.starters.filter((s): s is string => typeof s === 'string' && !!s.trim()).slice(0, 4) : [],
  };
}

export function AssistantEmptyState({ assistant, onStarter, disabled }: {
  assistant: ChatAssistantInfo;
  onStarter: (text: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="dg-rise-hero flex w-full max-w-xl flex-col items-center gap-3" data-assistant-empty-state={assistant.id}>
      <span
        aria-hidden="true"
        className="flex size-14 items-center justify-center rounded-2xl border border-line bg-brand-soft text-[28px] text-brand-text"
      >
        {assistant.emoji || <span className="text-[20px] font-semibold">{(assistant.name.trim()[0] || 'A').toUpperCase()}</span>}
      </span>
      <p className="text-[24px] font-medium leading-[1.15] tracking-[-0.015em] text-ink">{assistant.name}</p>
      {assistant.description && (
        <p className="max-w-md whitespace-pre-wrap break-words text-[13.5px] text-ink-3">{assistant.description}</p>
      )}
      {assistant.starters.length > 0 && (
        <ul className="mt-3 grid w-full gap-2 sm:grid-cols-2" aria-label={`Conversation starters for ${assistant.name}`}>
          {assistant.starters.map((s) => (
            <li key={s}>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onStarter(s)}
                className="flex h-full w-full items-start gap-2 rounded-xl border border-line bg-raised px-3.5 py-2.5 text-left text-[13px] leading-snug text-ink transition-colors duration-150 hover:border-line-2 hover:bg-hover disabled:opacity-50 [@media(pointer:coarse)]:min-h-11"
              >
                <MessageSquare className="mt-0.5 size-3.5 flex-shrink-0 text-ink-3" aria-hidden="true" />
                <span className="min-w-0 break-words">{s}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
