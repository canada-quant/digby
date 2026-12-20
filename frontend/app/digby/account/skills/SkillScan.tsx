'use client';

/**
 * ENG-20 — scan badges and findings, shared by Account → Skills (My skills,
 * Suggested, Registry) and the admin skill registry.
 *
 * A badge says clean / N warnings / N blocking problems (or not scanned yet).
 * The findings list shows each finding's category, severity, where it is
 * (field and line) and the server's MASKED excerpt — a secret's value is never
 * sent to the browser. All copy comes from the `skills` catalog.
 */

import { AlertTriangle, CheckCircle2, CircleSlash, ShieldAlert } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { useT } from '@/lib/i18n/client';
import type { ScanBadgeInfo, ScanCategory, ScanFinding, ScanSummary } from '@/lib/api/skills';

const CATEGORY_KEY: Record<ScanCategory, `category_${ScanCategory}`> = {
  secret: 'category_secret',
  exfiltration: 'category_exfiltration',
  safety_bypass: 'category_safety_bypass',
  remote_code: 'category_remote_code',
  obfuscation: 'category_obfuscation',
  prompt_injection: 'category_prompt_injection',
  hidden_unicode: 'category_hidden_unicode',
};

/** One line: clean / warnings / blocking problems / not scanned. */
export function ScanBadge({ scan, className }: { scan: ScanBadgeInfo | null | undefined; className?: string }) {
  const t = useT('skills');
  if (!scan) {
    return (
      <Badge variant="outline" className={className} data-scan-badge="none">
        <CircleSlash aria-hidden="true" /> {t('scanNotScanned')}
      </Badge>
    );
  }
  if (scan.verdict === 'block') {
    return (
      <Badge variant="destructive" className={className} data-scan-badge="block">
        <ShieldAlert aria-hidden="true" /> {t('scanBlock', { count: scan.counts.block })}
      </Badge>
    );
  }
  if (scan.verdict === 'warn') {
    return (
      <Badge variant="warning" className={className} data-scan-badge="warn">
        <AlertTriangle aria-hidden="true" /> {t('scanWarn', { count: scan.counts.warn })}
      </Badge>
    );
  }
  return (
    <Badge variant="success" className={className} data-scan-badge="clean">
      <CheckCircle2 aria-hidden="true" /> {t('scanClean')}
    </Badge>
  );
}

function FindingRow({ f }: { f: ScanFinding }) {
  const t = useT('skills');
  const field = f.field === 'body' ? t('fieldBody') : f.field === 'description' ? t('fieldDescription') : t('fieldName');
  return (
    <li data-finding={f.rule} className="rounded-md border border-border px-2.5 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={f.severity === 'block' ? 'destructive' : 'warning'}>{f.severity === 'block' ? t('severityBlock') : t('severityWarn')}</Badge>
        <span className="font-medium">{CATEGORY_KEY[f.category] ? t(CATEGORY_KEY[f.category]) : f.category}</span>
        <span className="text-muted-foreground tabular-nums">{t('scanFindingWhere', { field, line: f.line })}</span>
      </div>
      {f.excerpt && <code className="mt-1 block break-all font-mono text-[11.5px] text-muted-foreground">{f.excerpt}</code>}
    </li>
  );
}

/** The findings of one scan, block-first (the server orders them). Renders nothing for a clean scan. */
export function ScanFindings({ scan, title, className }: { scan: ScanSummary | null | undefined; title?: string; className?: string }) {
  const t = useT('skills');
  if (!scan || !scan.findings.length) return null;
  return (
    <section className={className} aria-label={title ?? t('scanFindingsTitle')} data-scan-findings>
      <p className="mb-1.5 text-xs font-medium">{title ?? t('scanFindingsTitle')}</p>
      <ul className="space-y-1.5">
        {scan.findings.map((f, i) => <FindingRow key={`${f.rule}-${f.field}-${f.line}-${i}`} f={f} />)}
      </ul>
      {scan.truncated && <p className="mt-1 text-[11.5px] text-muted-foreground">{t('scanTruncated')}</p>}
      {scan.override && <p className="mt-1 text-[11.5px] text-muted-foreground">{t('scanOverride', { reason: scan.override.reason })}</p>}
    </section>
  );
}
