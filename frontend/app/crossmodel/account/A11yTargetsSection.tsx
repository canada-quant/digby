'use client';

/**
 * Account → Appearance → Large tap targets (ticket dc5961ff).
 *
 * The ACCOUNT-LEVEL "large hit targets" accessibility mode (PUT
 * /api/crossmodel/preferences { a11yLargeTargetsEnabled }). Off (the
 * default) keeps the UI exactly as before; On grows the REAL size of the
 * shared interactive primitives — every control carrying the .dg-a11y-hit
 * marker (Button, Switch) gets min 44×44px (WCAG 2.5.8 target size / AAA
 * 2.5.5), so the tappable region is the visible control. Opt-in ⇒ the user
 * asked for bigger controls and the reflow they cause; once on, this very
 * switch (and every other Button/Switch) grows.
 *
 * Companions, not overlaps: the chat transcript's scrollbar is already wide
 * and keyboard-scrollable (`.scrollbar-lg`, always on for the transcript —
 * ticket db5dca7e), and the follow-up suggestion chips have their own toggle
 * above (ticket 110e5fee). Reduced-motion needs are honoured separately via
 * the OS's prefers-reduced-motion (globals.css).
 */
import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Switch } from '@/components/ui/switch';
import { preferencesApi } from '@/lib/api/crossmodel';
import { useT } from '@/lib/i18n/client';
import { applyLargeTargets } from '@/lib/a11y/large-targets';

export function A11yTargetsSection() {
  const t = useT('account');
  const tCommon = useT('common');
  // null = loading / older backend without the key (treat as OFF, the default).
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    preferencesApi.get()
      .then((p) => { if (alive) setEnabled(p.a11yLargeTargetsEnabled === true); })
      .catch(() => { if (alive) setEnabled(false); });
    return () => { alive = false; };
  }, []);

  const toggle = async (on: boolean) => {
    if (saving) return;
    setSaving(true);
    try {
      const p = await preferencesApi.updateCoding({ a11yLargeTargetsEnabled: on });
      setEnabled(p.a11yLargeTargetsEnabled === true);
      // Apply NOW — the dg-a11y-lg class + cache + same-tab event, so every
      // open page of this tab follows without a reload.
      applyLargeTargets(on);
      toast.success(on ? t('a11yTargetsSavedOn') : t('a11yTargetsSavedOff'));
    } catch (err: any) {
      toast.error(err?.response?.data?.error || err?.message || t('a11yTargetsSaveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-testid="a11y-large-targets-section">
      <h2 className="text-sm font-semibold mb-1 flex items-center gap-2">
        {t('a11yTargetsTitle')}
        {(saving || enabled === null) && <Loader2 className="size-3.5 animate-spin text-ink-3" aria-hidden />}
      </h2>
      <p className="text-xs text-muted-foreground mb-4">
        {t('a11yTargetsHint')}
      </p>
      <div className="flex items-center justify-between gap-3 rounded-lg border border-border px-4 py-3">
        <span className="text-sm">
          {enabled === null ? tCommon('loading') : enabled ? t('a11yTargetsOn') : t('a11yTargetsOff')}
        </span>
        <Switch
          aria-label={t('a11yTargetsTitle')}
          checked={enabled === true}
          disabled={saving || enabled === null}
          onCheckedChange={(v) => void toggle(v)}
          data-testid="a11y-large-targets-switch"
        />
      </div>
    </div>
  );
}
