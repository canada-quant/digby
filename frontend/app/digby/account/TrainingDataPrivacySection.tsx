'use client';

/**
 * Account → Profile → "Training data" (roadmap ENG-17): each person decides
 * whether their own runs may be exported as training trajectories for this
 * instance's models. Three choices — include, leave out, or the instance
 * default — and a line that says what applies right now. Not rendered for
 * Digby Kids accounts (ProfileTab), whose runs are never exported (the server
 * refuses them too).
 */

import { useCallback, useEffect, useState } from 'react';
import NextLink from 'next/link';
import { toast } from 'sonner';
import { Database, Loader2 } from 'lucide-react';
import { myStatusKey, trainingDataApi, TRAINING_DATA_HELP, type MyTrainingData } from '@/lib/api/training-data';
import { useT } from '@/lib/i18n/client';

const CHOICES = [
  { value: 'in', label: 'trainingChoiceIn' },
  { value: 'out', label: 'trainingChoiceOut' },
  { value: null, label: 'trainingChoiceDefault' },
] as const;

export function TrainingDataPrivacySection() {
  const [me, setMe] = useState<MyTrainingData | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const t = useT('account');

  useEffect(() => {
    trainingDataApi.mine().then((m) => { setMe(m); setError(false); }).catch(() => setError(true));
  }, []);

  const choose = useCallback(async (choice: 'in' | 'out' | null) => {
    setSaving(true);
    try {
      setMe(await trainingDataApi.setMine(choice));
    } catch {
      toast.error(t('trainingSaveFailed'));
    } finally {
      setSaving(false);
    }
  }, [t]);

  return <TrainingDataPrivacyView me={me} error={error} saving={saving} onChoose={(c) => void choose(c)} />;
}

/** Pure view (props in, markup out) — every state renders in a node test. */
export function TrainingDataPrivacyView({ me, error, saving, onChoose }: { me: MyTrainingData | null; error: boolean; saving?: boolean; onChoose?: (c: 'in' | 'out' | null) => void }) {
  const t = useT('account');
  return (
    <div className="rounded-xl border p-5 space-y-3" data-testid="training-data-privacy">
      <div className="flex items-center gap-2">
        <Database className="size-4 text-muted-foreground" />
        <h3 className="text-sm font-semibold">{t('trainingTitle')}</h3>
      </div>
      <p className="text-xs text-muted-foreground">
        {t(me?.piiRedaction ? 'trainingIntroPii' : 'trainingIntro')}{' '}
        <NextLink href={TRAINING_DATA_HELP} className="underline underline-offset-2">{t('trainingHowItWorks')}</NextLink>
      </p>
      {error && !me ? (
        <p className="text-xs text-destructive" data-testid="training-data-privacy-error">{t('trainingLoadFailed')}</p>
      ) : !me ? (
        <Loader2 className="size-4 animate-spin text-muted-foreground" />
      ) : (
        <>
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t('trainingChoiceAria')}>
            {CHOICES.map((c) => {
              const active = me.choice === c.value;
              return (
                <button key={String(c.value)} type="button" role="radio" aria-checked={active} disabled={saving}
                  onClick={() => onChoose?.(c.value)}
                  className={`rounded-md border px-3 py-1.5 text-xs font-medium disabled:opacity-50 ${active ? 'bg-brand text-brand-foreground' : 'hover:bg-muted'}`}>
                  {t(c.label)}
                </button>
              );
            })}
          </div>
          <p className="text-xs" data-testid="training-data-privacy-status">{t(myStatusKey(me))}</p>
        </>
      )}
    </div>
  );
}

export default TrainingDataPrivacySection;
