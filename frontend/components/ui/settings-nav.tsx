'use client';

/**
 * Shared grouped navigation chrome for Settings (/account) and Admin (/admin).
 *
 * - Desktop (md+): sticky left sidebar with clearly labeled groups and 1-click
 *   vertical navigation — eliminates endless horizontal tab scrolling.
 * - Mobile (<md): top-level group ScrollableTabBar (owned by the page) paired
 *   with SettingsMobileSubNav pill strip underneath for the 2–6 items inside
 *   the active group. All touch targets respect the 44px coarse-pointer floor.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

export interface SettingsNavItem<T extends string = string> {
  id: T;
  label: string;
  icon: React.ElementType;
  badge?: number;
}

export interface SettingsNavGroup<G extends string = string, T extends string = string> {
  id: G;
  label: string;
  icon: React.ElementType;
  items: readonly SettingsNavItem<T>[];
}

/** Pure: find the group containing `itemId` (or the first group as fallback). */
export function findGroupForItem<G extends string, T extends string>(
  groups: readonly SettingsNavGroup<G, T>[],
  itemId: T,
): SettingsNavGroup<G, T> | undefined {
  return groups.find((g) => g.items.some((item) => item.id === itemId)) ?? groups[0];
}

/** Pure: sum any numeric badges across a group's items (undefined if 0). */
export function groupBadgeTotal<G extends string, T extends string>(
  group: SettingsNavGroup<G, T>,
): number | undefined {
  const total = group.items.reduce((sum, item) => sum + (item.badge ?? 0), 0);
  return total > 0 ? total : undefined;
}

/** Desktop grouped vertical sidebar (hidden below md). */
export function SettingsSidebarNav<G extends string, T extends string>({
  groups,
  activeId,
  onSelect,
  ariaLabel,
  footer,
  className,
}: {
  groups: readonly SettingsNavGroup<G, T>[];
  activeId: T;
  onSelect: (id: T) => void;
  ariaLabel: string;
  footer?: React.ReactNode;
  className?: string;
}) {
  return (
    <aside
      aria-label={ariaLabel}
      className={cn(
        'hidden md:flex md:flex-col md:w-56 lg:w-60 shrink-0 border-r border-line bg-background overflow-y-auto overscroll-y-contain py-5 px-3',
        className,
      )}
    >
      <nav className="space-y-5">
        {groups.map((group) => (
          <div key={group.id}>
            <div className="px-2.5 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/80">
              {group.label}
            </div>
            <ul className="space-y-0.5">
              {group.items.map((item) => {
                const active = item.id === activeId;
                const Icon = item.icon;
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => onSelect(item.id)}
                      aria-current={active ? 'page' : undefined}
                      data-settings-nav={item.id}
                      className={cn(
                        'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13.5px] transition-colors',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-ring/70 focus-visible:ring-offset-1 focus-visible:ring-offset-background',
                        active
                          ? 'bg-brand-soft text-brand-text font-medium'
                          : 'text-ink-2 hover:bg-hover hover:text-ink',
                      )}
                    >
                      <Icon
                        className={cn(
                          'size-4 shrink-0',
                          active ? 'text-brand-accent' : 'text-ink-3',
                        )}
                        aria-hidden
                      />
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      {item.badge != null && item.badge > 0 && (
                        <span className="inline-flex items-center justify-center min-w-5 h-5 px-1.5 rounded-full bg-warn/90 text-send-ink dark:text-background text-[10px] font-bold leading-none tabular-nums">
                          {item.badge}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>
      {footer ? <div className="mt-5 pt-4 border-t border-line/70">{footer}</div> : null}
    </aside>
  );
}

/** Mobile pill sub-navigation bar for the active group's items (hidden at md+). */
export function SettingsMobileSubNav<T extends string>({
  items,
  activeId,
  onSelect,
  ariaLabel,
}: {
  items: readonly SettingsNavItem<T>[];
  activeId: T;
  onSelect: (id: T) => void;
  ariaLabel: string;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const pillRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [overflow, setOverflow] = useState({ left: false, right: false });

  const updateOverflow = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const { scrollLeft, scrollWidth, clientWidth } = el;
    const max = scrollWidth - clientWidth;
    setOverflow({
      left: scrollLeft > 2,
      right: max > 2 && scrollLeft < max - 2,
    });
  }, []);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    updateOverflow();
    const ro = new ResizeObserver(updateOverflow);
    ro.observe(el);
    el.addEventListener('scroll', updateOverflow, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener('scroll', updateOverflow);
    };
  }, [updateOverflow, items.length]);

  useEffect(() => {
    const node = pillRefs.current.get(activeId);
    const reduce = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    node?.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
  }, [activeId]);

  if (items.length <= 1) return null;

  return (
    <div className="md:hidden relative border-t border-line/60 bg-muted/25">
      <div
        ref={scrollerRef}
        role="navigation"
        aria-label={ariaLabel}
        className="flex items-center gap-1.5 overflow-x-auto overscroll-x-contain px-4 py-2 scrollbar-none snap-x snap-mandatory [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden"
      >
        {items.map((item) => {
          const active = item.id === activeId;
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              ref={(node) => {
                if (node) pillRefs.current.set(item.id, node);
                else pillRefs.current.delete(item.id);
              }}
              type="button"
              onClick={() => onSelect(item.id)}
              aria-current={active ? 'page' : undefined}
              data-settings-subnav={item.id}
              className={cn(
                'shrink-0 snap-start inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors',
                'min-h-8 [@media(pointer:coarse)]:min-h-10',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-ring/70',
                active
                  ? 'border-brand-accent/50 bg-brand-soft text-brand-text'
                  : 'border-transparent bg-background/80 text-muted-foreground hover:text-foreground hover:bg-hover',
              )}
            >
              <Icon className="size-3.5 shrink-0" aria-hidden />
              <span>{item.label}</span>
              {item.badge != null && item.badge > 0 && (
                <span className="inline-flex items-center justify-center min-w-4 h-4 px-1 rounded-full bg-warn/90 text-send-ink dark:text-background text-[9.5px] font-bold leading-none tabular-nums">
                  {item.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>
      {overflow.left && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-y-0 left-0 w-7 bg-gradient-to-r from-background to-transparent"
        />
      )}
      {overflow.right && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-y-0 right-0 w-7 bg-gradient-to-l from-background to-transparent"
        />
      )}
    </div>
  );
}
