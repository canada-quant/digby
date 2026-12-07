'use client';

/**
 * MarkdownStatCard — the inline stat-card renderer (ticket 36d1f586).
 *
 * A model answer that contains a fenced ```statcard block with a StatCardSpec
 * JSON body renders HERE, as a real stat card in the message bubble: per
 * combatant name/role/level, an HP bar, labelled resource bars (an over-cap
 * bar renders in the alert tone with its true numbers), a stat-tile row,
 * secondary numbers, a whose-turn line, and action buttons that POST their
 * label as the user's next message through SendFromMarkdownContext (the
 * chat view's own send(), the same path a typed message takes).
 *
 * Design notes (why it looks like this):
 *  - Plain HTML + Tailwind with hand-rolled bars (the ProjectStatusCard
 *    ProgressBar idiom: role="progressbar" + a width-styled div). No chart
 *    library, no SVG string building — everything renders deterministically
 *    under renderToStaticMarkup, so the node-environment vitest suite can
 *    prove it works (the same constraint MarkdownChart was built under).
 *  - NO string from the model is ever used as HTML or as an attribute value;
 *    every width comes from a number we computed, and React escapes every
 *    label. A hostile "spec" cannot inject markup.
 *  - Fail-safe is decided HERE: a spec that will not parse renders a one-line
 *    reason plus the raw source in the ordinary code block (the mermaid
 *    error phase) — never a broken bubble, never dropped content.
 *  - Buttons outside a chat view (no SendFromMarkdownContext provider — the
 *    /help renderer reuses MarkdownContent) render disabled and inert, the
 *    TaskCard no-provider contract: complete card, no send.
 */

import { memo, useContext, useMemo } from 'react';
import {
  barPercent,
  formatBarNumbers,
  formatLevel,
  isBarLow,
  isBarOverCap,
  parseStatCardSpec,
  type StatCardBar,
  type StatCardCombatant,
} from '@/lib/statcard-spec';
import { SendFromMarkdownContext } from '@/lib/send-from-markdown-context';
import { cn } from '@/lib/utils';
import { MarkdownCodeBlock } from './markdown-code-block';

export interface MarkdownStatCardProps {
  /** Raw body of the ```statcard fence (JSON). */
  source: string;
}

/**
 * An action button. Tapping it SENDS the label as the user's next message —
 * exactly what the ticket asks for ("action buttons that post their label as
 * the user's next message"), the same tap-to-send contract the Retry control
 * follows. Without a provider (help pages, dashboards) the button renders
 * disabled: the card stays complete, the send stays impossible.
 */
function ActionButton({ label }: { label: string }) {
  const send = useContext(SendFromMarkdownContext);
  return (
    <button
      type="button"
      data-statcard-action
      disabled={!send}
      title={send ? `Send “${label}”` : 'Action buttons work inside a chat'}
      aria-label={`Send “${label}” as your next message`}
      onClick={send ? () => send(label) : undefined}
      className="inline-flex items-center gap-1.5 rounded-lg border border-line-2 bg-bg-2 px-3 py-1.5 text-[13px] font-medium text-ink transition-colors duration-150 hover:border-ink-3 hover:bg-hover active:bg-active disabled:cursor-not-allowed disabled:opacity-50"
    >
      {label}
    </button>
  );
}

/** One labelled resource bar. The value readout is verbatim; the FILL is clamped. */
function StatBar({ bar, primary }: { bar: StatCardBar; primary?: boolean }) {
  const over = isBarOverCap(bar);
  const low = !over && isBarLow(bar);
  return (
    <div data-statcard-bar={over ? 'over' : 'ok'} className={cn('min-w-0', primary ? 'mt-2.5' : 'mt-2')}>
      <div className="flex items-baseline justify-between gap-2">
        <span className={cn('truncate', primary ? 'text-[12.5px] font-medium text-ink-2' : 'text-[11.5px] text-ink-3')}>
          {bar.label}
        </span>
        <span
          className={cn(
            'shrink-0 font-mono text-[11.5px] tabular-nums',
            over ? 'font-semibold text-warn-ink' : 'text-ink-3',
          )}
        >
          {formatBarNumbers(bar)}
          {over ? ' — over cap' : low ? ' — low' : ''}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={`${bar.label}: ${formatBarNumbers(bar)}`}
        aria-valuemin={0}
        aria-valuemax={bar.max}
        aria-valuenow={Math.max(0, Math.min(bar.value, bar.max))}
        aria-valuetext={`${formatBarNumbers(bar)}${over ? ', over cap' : low ? ', low' : ''}`}
        className="mt-1 h-1.5 w-full min-w-0 overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn('h-full rounded-full', over || low ? 'bg-warning' : primary ? 'bg-success-accent' : 'bg-info')}
          style={{ width: `${barPercent(bar)}%` }}
        />
      </div>
    </div>
  );
}

/** One combatant block. `turn` highlights the block whose name matches. */
function Combatant({ combatant, isTurn }: { combatant: StatCardCombatant; isTurn: boolean }) {
  return (
    <div
      data-statcard-combatant={isTurn ? 'turn' : undefined}
      className={cn('rounded-xl border p-3', isTurn ? 'border-line-2 bg-bg-2' : 'border-line')}
    >
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        {isTurn && <span aria-hidden className="text-[12px] text-ink-3">▸</span>}
        <span className="text-[14px] font-semibold text-ink">{combatant.name}</span>
        {combatant.role && <span className="text-[12px] text-ink-3">{combatant.role}</span>}
        {combatant.level !== undefined && (
          <span className="ml-auto shrink-0 rounded-md bg-muted px-1.5 py-[1px] font-mono text-[11px] tabular-nums text-ink-2">
            {formatLevel(combatant.level)}
          </span>
        )}
      </div>
      {combatant.hp && <StatBar bar={combatant.hp} primary />}
      {combatant.resources.map((bar, i) => (
        <StatBar key={`${i}-${bar.label}`} bar={bar} />
      ))}
      {combatant.stats.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {combatant.stats.map((tile, i) => (
            <div
              key={`${i}-${tile.label}`}
              data-statcard-tile
              className="min-w-[68px] flex-1 basis-[calc(25%-0.375rem)] rounded-lg bg-muted px-2 py-1 text-center"
            >
              <div className="text-[10px] font-medium uppercase tracking-wide text-ink-3">{tile.label}</div>
              <div className="font-mono text-[13px] font-semibold tabular-nums text-ink">{tile.value}</div>
            </div>
          ))}
        </div>
      )}
      {combatant.numbers.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11.5px] text-ink-3">
          {combatant.numbers.map((pair, i) => (
            <span key={`${i}-${pair.label}`}>
              <span className="font-medium text-ink-2">{pair.label}:</span> {pair.value}
            </span>
          ))}
        </div>
      )}
      {combatant.actions.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-2">
          {combatant.actions.map((label) => (
            <ActionButton key={label} label={label} />
          ))}
        </div>
      )}
    </div>
  );
}

/** The fail-safe frame: a one-line reason plus the raw source, never a dropped block. */
function StatCardFallback({ reason, source }: { reason: string; source: string }) {
  return (
    <div data-statcard-error="1" className="my-4 overflow-hidden rounded-[14px] border border-line bg-raised">
      <div className="border-b border-line px-3.5 py-2 text-[12px] font-medium text-ink-2">
        Stat card not rendered — {reason}
      </div>
      <MarkdownCodeBlock language="statcard" code={source} />
    </div>
  );
}

export const MarkdownStatCard = memo(function MarkdownStatCard({ source }: MarkdownStatCardProps) {
  const result = useMemo(() => parseStatCardSpec(source), [source]);

  if (!result.ok) {
    return <StatCardFallback reason={result.reason} source={source} />;
  }

  const spec = result.spec;
  const turnKey = spec.turn?.trim().toLowerCase();
  return (
    <figure
      data-statcard="1"
      className="my-4 rounded-[14px] border border-line bg-raised p-3 sm:p-4"
      aria-label={spec.title ? `Stat card: ${spec.title}` : 'Stat card'}
    >
      {spec.title && <figcaption className="mb-1 text-[13.5px] font-semibold text-ink">{spec.title}</figcaption>}
      {spec.turn && (
        <div data-statcard-turn className="mb-2 text-[12px] text-ink-3">
          Turn: <span className="font-medium text-ink-2">{spec.turn}</span>
        </div>
      )}
      <div className="flex flex-col gap-2">
        {spec.combatants.map((combatant, i) => (
          <Combatant
            key={`${i}-${combatant.name}`}
            combatant={combatant}
            isTurn={!!turnKey && combatant.name.toLowerCase() === turnKey}
          />
        ))}
      </div>
      {spec.actions.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2 border-t border-line pt-3">
          {spec.actions.map((label) => (
            <ActionButton key={label} label={label} />
          ))}
        </div>
      )}
    </figure>
  );
});
