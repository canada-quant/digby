'use client';

/**
 * Account → Appearance → Follow-up suggestions (ticket 110e5fee).
 *
 * The ACCOUNT-LEVEL default for the follow-up question chips rendered under
 * assistant replies (PUT /api/crossmodel/preferences
 * { followUpSuggestionsEnabled }). On (the default) keeps today's behavior for
 * every chat that has not opted out; Off turns the chips off account-wide —
 * a chat can still turn them back on per chat (chat Settings → Follow-up
 * suggestions, which writes followUpsEnabled: true and wins over this
 * default). A no-chips directive in a chat's own standing instructions
 * suppresses regardless of either switch.
 */
import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Switch } from '@/components/ui/switch';
import { preferencesApi } from '@/lib/api/crossmodel';
import { useT } from '@/lib/i18n/client';

export function FollowUpSuggestionsSection() {
  const t = useT('account');
  const tCommon = useT('common');
  // null = loading / older backend without the key (treat as ON, the default).
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    preferencesApi.get()
      .then((p) => { if (alive) setEnabled(p.followUpSuggestionsEnabled !== false); })
      .catch(() => { if (alive) setEnabled(true); });
    return () => { alive = false; };
  }, []);

  const toggle = async (on: boolean) => {
    if (saving) return;
    setSaving(true);
    try {
      const p = await preferencesApi.updateCoding({ followUpSuggestionsEnabled: on });
      setEnabled(p.followUpSuggestionsEnabled !== false);
      toast.success(on ? t('followUpSavedOn') : t('followUpSavedOff'));
    } catch (err: any) {
      toast.error(err?.response?.data?.error || err?.message || t('followUpSaveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-testid="follow-up-suggestions-section">
      <h2 className="text-sm font-semibold mb-1 flex items-center gap-2">
        {t('followUpTitle')}
        {(saving || enabled === null) && <Loader2 className="size-3.5 animate-spin text-ink-3" aria-hidden />}
      </h2>
      <p className="text-xs text-muted-foreground mb-4">
        {t('followUpHint')}
      </p>
      <div className="flex items-center justify-between gap-3 rounded-lg border border-border px-4 py-3">
        <span className="text-sm">
          {enabled === null ? tCommon('loading') : enabled ? t('followUpOn') : t('followUpOff')}
        </span>
        <Switch
          aria-label={t('followUpTitle')}
          checked={enabled !== false}
          disabled={saving || enabled === null}
          onCheckedChange={(v) => void toggle(v)}
          data-testid="follow-up-suggestions-switch"
        />
      </div>
    </div>
  );
}
