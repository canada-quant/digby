'use client';

/**
 * G09 — Specific Approval Card details & Clickable External Receipt banner.
 *
 * - `ApprovalPreviewDetails`: renders structured `Who` / `Where` / `What changes`
 *   / `Amount` fields plus a clear Reversible / Irreversible badge when a
 *   confirmation carries `approvalPreview`. Returns `null` on legacy
 *   confirmations without `approvalPreview` so existing cards stay untouched.
 * - `ApprovalReceiptBanner`: renders a confirmed external receipt with a
 *   clickable HTTPS link (routed via device-aware `external-links.ts`: native
 *   macOS WKWebView sidebar on Digby.app, native blank anchor on iOS/Android
 *   PWA & browsers — never an iframe) and/or external record ID.
 * - `surfaceConfirmReceipt`: shows a toast with a clickable receipt action
 *   button immediately upon confirmation.
 */

import type { MouseEvent } from 'react';
import { AlertTriangle, CheckCircle2, ExternalLink, RotateCcw, ShieldCheck, X } from 'lucide-react';
import { toast } from 'sonner';
import type { ApprovalPreview, ExternalReceipt } from '@/lib/api/crossmodel';
import { openExternalUrl, resolveExternalLinkProtocol } from '@/lib/external-links';
import { useT } from '@/lib/i18n/client';
import { cn } from '@/lib/utils';

/** Validate that a receipt URL is a safe external HTTPS URL (no javascript:/data:/credentials/loopback). */
export function isSafeReceiptUrl(raw: string | null | undefined): raw is string {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    const host = u.hostname.toLowerCase();
    if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1') return false;
    return true;
  } catch {
    return false;
  }
}

export function ApprovalPreviewDetails({
  preview,
  compact = false,
  className,
}: {
  preview?: ApprovalPreview | null;
  compact?: boolean;
  className?: string;
}) {
  const t = useT('chat');
  if (!preview) return null;

  return (
    <div
      data-approval-preview
      className={cn(
        'rounded-lg border border-line bg-bg-2/70 text-ink-2',
        compact ? 'px-2.5 py-2 text-[11.5px] space-y-1.5' : 'px-3 py-2.5 text-[12.5px] space-y-2',
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span
          data-approval-reversibility={preview.reversible ? 'reversible' : 'irreversible'}
          className={cn(
            'inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium',
            compact ? 'text-[10.5px]' : 'text-[11px]',
            preview.reversible
              ? 'bg-success-muted text-success-strong'
              : 'bg-warn/15 text-warn-ink',
          )}
        >
          {preview.reversible ? (
            <RotateCcw className="size-3 shrink-0" aria-hidden="true" />
          ) : (
            <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
          )}
          {preview.reversible ? t('approvalReversible') : t('approvalIrreversible')}
        </span>
      </div>

      <dl className={cn('grid gap-x-2.5 gap-y-1', compact ? 'grid-cols-[auto_1fr]' : 'grid-cols-[minmax(84px,auto)_1fr]')}>
        {preview.who && (
          <>
            <dt className="font-medium text-ink-3 whitespace-nowrap">{t('approvalPreviewWho')}</dt>
            <dd data-approval-who className="min-w-0 break-words text-ink">
              {preview.who}
            </dd>
          </>
        )}
        <dt className="font-medium text-ink-3 whitespace-nowrap">{t('approvalPreviewWhere')}</dt>
        <dd data-approval-where className="min-w-0 break-words text-ink">
          {preview.where}
        </dd>
        <dt className="font-medium text-ink-3 whitespace-nowrap">{t('approvalPreviewWhatChanges')}</dt>
        <dd data-approval-what className="min-w-0 break-words text-ink">
          {preview.whatChanges}
        </dd>
        {preview.amount && (
          <>
            <dt className="font-medium text-ink-3 whitespace-nowrap">{t('approvalPreviewAmount')}</dt>
            <dd data-approval-amount className="min-w-0 break-words font-semibold tabular-nums text-ink">
              {preview.amount}
            </dd>
          </>
        )}
      </dl>
    </div>
  );
}

export function ApprovalReceiptBanner({
  receipt,
  onDismiss,
  compact = false,
  className,
}: {
  receipt: ExternalReceipt;
  onDismiss?: () => void;
  compact?: boolean;
  className?: string;
}) {
  const t = useT('chat');
  const tHome = useT('home');
  const safeUrl = isSafeReceiptUrl(receipt.url) ? receipt.url : null;
  const verification = receipt.verification;
  const isMismatch = verification?.status === 'mismatch';
  const isVerified = verification?.status === 'verified';
  const isUnverifiable = verification?.status === 'unverifiable';

  const handleLinkClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (!safeUrl) return;
    const { protocol } = resolveExternalLinkProtocol(safeUrl);
    if (protocol === 'desktop-sidebar') {
      e.preventDefault();
      openExternalUrl(safeUrl);
    }
  };

  return (
    <div
      data-approval-receipt
      data-approval-receipt-verification={verification?.status ?? 'none'}
      className={cn(
        'flex items-start justify-between gap-2 rounded-xl border text-ink',
        isMismatch ? 'border-destructive/40 bg-destructive/10' : 'border-ok/40 bg-success-muted',
        compact ? 'px-2.5 py-2 text-[11.5px]' : 'px-3.5 py-2.5 text-[12.5px]',
        className,
      )}
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {isMismatch ? (
            <AlertTriangle className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="size-3.5 shrink-0 text-success-accent" aria-hidden="true" />
          )}
          <span className="font-medium text-ink">{t('approvalReceiptConfirmed')}</span>
          <span className="text-ink-2 break-words">{receipt.label}</span>
          {isVerified && (
            <span
              data-external-record-status="verified"
              className="inline-flex items-center gap-1 rounded-full border border-ok/40 bg-success-soft px-2 py-0.5 text-[10.5px] font-medium text-success-strong"
            >
              <ShieldCheck className="size-3 shrink-0" aria-hidden="true" />
              {tHome('externalRecordVerified')}
            </span>
          )}
          {isMismatch && (
            <span
              data-external-record-status="mismatch"
              className="inline-flex items-center gap-1 rounded-full border border-destructive/40 bg-destructive/10 px-2 py-0.5 text-[10.5px] font-medium text-destructive"
            >
              <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
              {tHome('externalRecordMismatch')}
            </span>
          )}
          {isUnverifiable && (
            <span
              data-external-record-status="unverifiable"
              className="inline-flex items-center gap-1 rounded-full border border-line bg-bg-2 px-2 py-0.5 text-[10.5px] font-medium text-ink-3"
            >
              {tHome('externalRecordUnverifiable')}
            </span>
          )}
          {safeUrl ? (
            <a
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={handleLinkClick}
              data-approval-receipt-link
              className="inline-flex items-center gap-1 font-medium text-ink underline decoration-line-2 underline-offset-[3px] hover:decoration-ink"
            >
              {t('approvalReceiptOpen')}
              <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
            </a>
          ) : receipt.recordId ? (
            <span data-approval-receipt-id className="font-mono text-[11px] text-ink-3">
              {t('approvalReceiptRecordId', { id: receipt.recordId })}
            </span>
          ) : null}
        </div>
        {isMismatch && verification?.mismatches && verification.mismatches.length > 0 && (
          <ul data-external-record-mismatches className="list-disc pl-5 text-[11px] leading-snug text-destructive">
            {verification.mismatches.map((m, i) => (
              <li key={i} className="break-words">{m}</li>
            ))}
          </ul>
        )}
      </div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label={t('approvalReceiptDismiss')}
          className="rounded-md p-0.5 text-ink-3 hover:bg-hover hover:text-ink transition-colors"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/**
 * Surface a clickable external receipt via toast after confirmation succeeds.
 * Returns `true` when a receipt toast was displayed.
 */
export function surfaceConfirmReceipt(
  receipt: ExternalReceipt | undefined | null,
  labels?: { confirmed?: string; openReceipt?: string },
): boolean {
  if (!receipt || !receipt.label) return false;
  const safeUrl = isSafeReceiptUrl(receipt.url) ? receipt.url : null;
  const title = labels?.confirmed ? `${labels.confirmed} — ${receipt.label}` : receipt.label;
  if (safeUrl) {
    toast.success(title, {
      duration: 15_000,
      action: {
        label: labels?.openReceipt || 'Open receipt',
        onClick: () => openExternalUrl(safeUrl),
      },
    });
    return true;
  }
  toast.success(receipt.recordId ? `${title} (${receipt.recordId})` : title);
  return true;
}
