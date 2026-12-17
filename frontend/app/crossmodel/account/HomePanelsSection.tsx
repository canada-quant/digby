'use client';

/**
 * Account → Appearance → Home screen panel visibility.
 *
 * Persists per-user visibility toggles for the Home page's "Waiting on you"
 * (Task board) feed and Live panels section via `GET / PUT /api/crossmodel/preferences`
 * and mirrors writes into the client localStorage cache so returning to Home
 * updates immediately without a flash.
 */

import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Switch } from '@/components/ui/switch';
import { preferencesApi } from '@/lib/api/crossmodel';
import { writeCachedHomeVisibility, type HomeVisibilityState } from '@/lib/home-visibility';
import { useT } from '@/lib/i18n/client';

export function HomePanelsSection() {
  const t = useT('account');
  const [state, setState] = useState<HomeVisibilityState | null>(null);
  const [saving, setSaving] = useState<'taskBoard' | 'livePanels' | null>(null);

  useEffect(() => {
    let alive = true;
    preferencesApi
      .get()
      .then((p) => {
        if (!alive) return;
        const next: HomeVisibilityState = {
          homeTaskBoardVisible: p.homeTaskBoardVisible !== false,
          homeLivePanelsVisible: p.homeLivePanelsVisible !== false,
        };
        setState(next);
        writeCachedHomeVisibility(next);
      })
      .catch(() => {
        if (alive) {
          setState({ homeTaskBoardVisible: true, homeLivePanelsVisible: true });
        }
      });
    return () => {
      alive = false;
    };
  }, []);

  const toggleField = async (field: keyof HomeVisibilityState, nextVal: boolean) => {
    if (saving || !state) return;
    setSaving(field === 'homeTaskBoardVisible' ? 'taskBoard' : 'livePanels');
    try {
      const p = await preferencesApi.updateCoding({ [field]: nextVal });
      const resolved: HomeVisibilityState = {
        homeTaskBoardVisible: p.homeTaskBoardVisible !== false,
        homeLivePanelsVisible: p.homeLivePanelsVisible !== false,
      };
      setState(resolved);
      writeCachedHomeVisibility(resolved);
      toast.success(nextVal ? t('homePanelsSavedOn') : t('homePanelsSavedOff'));
    } catch (err: any) {
      toast.error(err?.response?.data?.error || err?.message || t('homePanelsSaveFailed'));
    } finally {
      setSaving(null);
    }
  };

  return (
    <div data-testid="home-panels-visibility-section">
      <h2 className="text-sm font-semibold mb-1 flex items-center gap-2">
        {t('homePanelsSectionTitle')}
        {(saving !== null || state === null) && (
          <Loader2 className="size-3.5 animate-spin text-ink-3" aria-hidden />
        )}
      </h2>
      <p className="text-xs text-muted-foreground mb-4">
        {t('homePanelsSectionHint')}
      </p>
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border px-4 py-3">
          <div className="min-w-0">
            <div className="text-sm font-medium">{t('homeTaskBoardToggleTitle')}</div>
            <div className="text-xs text-muted-foreground">{t('homeTaskBoardToggleDesc')}</div>
          </div>
          <Switch
            aria-label={t('homeTaskBoardToggleTitle')}
            checked={state !== null ? state.homeTaskBoardVisible : true}
            disabled={saving !== null || state === null}
            onCheckedChange={(v) => void toggleField('homeTaskBoardVisible', v)}
            data-testid="home-task-board-visible-switch"
          />
        </div>

        <div className="flex items-center justify-between gap-3 rounded-lg border border-border px-4 py-3">
          <div className="min-w-0">
            <div className="text-sm font-medium">{t('homeLivePanelsToggleTitle')}</div>
            <div className="text-xs text-muted-foreground">{t('homeLivePanelsToggleDesc')}</div>
          </div>
          <Switch
            aria-label={t('homeLivePanelsToggleTitle')}
            checked={state !== null ? state.homeLivePanelsVisible : true}
            disabled={saving !== null || state === null}
            onCheckedChange={(v) => void toggleField('homeLivePanelsVisible', v)}
            data-testid="home-live-panels-visible-switch"
          />
        </div>
      </div>
    </div>
  );
}
