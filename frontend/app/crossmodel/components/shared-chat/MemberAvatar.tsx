'use client';

/**
 * CHAT-14 — a person's avatar in a shared conversation: their picture when
 * they have one, else their initials on a colour derived from their id (so a
 * person keeps the same colour across devices). Purely presentational.
 */
import { cn } from '@/lib/utils';

const TONES = [
  'bg-sky-100 text-sky-800 dark:bg-sky-900/50 dark:text-sky-200',
  'bg-orange-100 text-orange-800 dark:bg-orange-900/50 dark:text-orange-200',
  'bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200',
  'bg-rose-100 text-rose-800 dark:bg-rose-900/50 dark:text-rose-200',
  'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/50 dark:text-indigo-200',
  'bg-teal-100 text-teal-800 dark:bg-teal-900/50 dark:text-teal-200',
];

/** Pure: a stable tone index for an id. */
export function avatarTone(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % TONES.length;
}

/** Pure: up to two initials of a display name. */
export function initialsFor(name: string): string {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  const picked = parts.length >= 2 ? [parts[0], parts[parts.length - 1]] : parts.slice(0, 1);
  return picked.map((p) => Array.from(p)[0] ?? '').join('').toUpperCase() || '?';
}

export function MemberAvatar({ userId, name, avatar, size = 'md', ring, className }: {
  userId: string;
  name: string;
  avatar?: string | null;
  size?: 'xs' | 'sm' | 'md';
  /** A ring that separates stacked avatars from each other and the page. */
  ring?: boolean;
  className?: string;
}) {
  const dims = size === 'xs' ? 'size-5 text-[9px]' : size === 'sm' ? 'size-6 text-[10px]' : 'size-8 text-[11px]';
  const base = cn('inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-full font-medium', dims, ring && 'ring-2 ring-background', className);
  if (avatar && /^(https?:|data:image\/|\/)/.test(avatar)) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={avatar} alt="" aria-hidden="true" className={cn(base, 'object-cover')} />;
  }
  return (
    <span aria-hidden="true" className={cn(base, TONES[avatarTone(userId)])}>
      {initialsFor(name)}
    </span>
  );
}
