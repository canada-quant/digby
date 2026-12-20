'use client';

/**
 * SUP-7 — a phone line's settings (an agent's number, or a person's own
 * Digby number): who may call and text it, the greeting said after the
 * disclosure, voicemail, what happens to anyone else, and the two switches
 * that widen an allowed person's text conversation. Used by the agent's
 * Phone tab and Account → Phone. Every string comes from the `telephony`
 * catalog.
 */

import { useId, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Switch } from '@/components/ui/switch';
import { useT } from '@/lib/i18n/client';
import { parseNumberLines, telephonyErrorMessage, type LineSettings } from '@/lib/api/telephony';

const FIELD = 'w-full rounded-md border border-line bg-transparent px-2.5 py-1.5 text-sm text-ink outline-none placeholder:text-ink-3 focus:border-brand-ring';
const BTN = 'inline-flex items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 [@media(pointer:coarse)]:min-h-11';

function Toggle({ label, hint, checked, onChange, disabled, testId }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; testId: string }) {
  return (
    <label className="flex items-start justify-between gap-3 py-1.5" data-line-toggle={testId}>
      <span className="min-w-0">
        <span className="block text-[13px] text-ink">{label}</span>
        {hint && <span className="block text-[11px] text-ink-3">{hint}</span>}
      </span>
      <Switch checked={checked} onCheckedChange={onChange} disabled={disabled} aria-label={label} className="mt-0.5 flex-shrink-0" />
    </label>
  );
}

export function LineSettingsForm({ initial, onSave, disabled }: { initial: LineSettings; onSave: (patch: Partial<LineSettings>) => Promise<LineSettings>; disabled?: boolean }) {
  const t = useT('telephony');
  const id = useId();
  const [callers, setCallers] = useState(initial.allowedCallers.join('\n'));
  const [texters, setTexters] = useState(initial.allowedTexters.join('\n'));
  const [greeting, setGreeting] = useState(initial.greeting);
  const [voicemail, setVoicemail] = useState(initial.voicemailEnabled);
  const [unknown, setUnknown] = useState<LineSettings['unknownSenderPolicy']>(initial.unknownSenderPolicy);
  const [connectors, setConnectors] = useState(initial.allowConnectors);
  const [memory, setMemory] = useState(initial.allowOwnerMemory);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const s = await onSave({
        allowedCallers: parseNumberLines(callers),
        allowedTexters: parseNumberLines(texters),
        greeting,
        voicemailEnabled: voicemail,
        unknownSenderPolicy: unknown,
        allowConnectors: connectors,
        allowOwnerMemory: memory,
      });
      setCallers(s.allowedCallers.join('\n'));
      setTexters(s.allowedTexters.join('\n'));
      setGreeting(s.greeting);
      toast.success(t('savedToast'));
    } catch (err) {
      setError(telephonyErrorMessage(err, t('saveFailed')));
    } finally {
      setSaving(false);
    }
  };

  const off = disabled || saving;
  return (
    <form onSubmit={save} className="space-y-4" data-line-settings aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="text-[13px] font-semibold text-ink">{t('settingsTitle')}</h3>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor={`${id}-callers`} className="mb-1 block text-[12.5px] font-medium text-ink">{t('allowedCallersLabel')}</label>
          <textarea id={`${id}-callers`} rows={3} value={callers} onChange={(e) => setCallers(e.target.value)} disabled={off} placeholder={t('numbersPlaceholder')} className={`${FIELD} font-mono text-[12.5px]`} data-allowed-callers />
          <p className="mt-1 text-[11px] text-ink-3">{t('allowedCallersHint')}</p>
        </div>
        <div>
          <label htmlFor={`${id}-texters`} className="mb-1 block text-[12.5px] font-medium text-ink">{t('allowedTextersLabel')}</label>
          <textarea id={`${id}-texters`} rows={3} value={texters} onChange={(e) => setTexters(e.target.value)} disabled={off} placeholder={t('numbersPlaceholder')} className={`${FIELD} font-mono text-[12.5px]`} data-allowed-texters />
          <p className="mt-1 text-[11px] text-ink-3">{t('allowedTextersHint')}</p>
        </div>
      </div>
      <div>
        <label htmlFor={`${id}-greeting`} className="mb-1 block text-[12.5px] font-medium text-ink">{t('greetingLabel')}</label>
        <input id={`${id}-greeting`} type="text" maxLength={300} value={greeting} onChange={(e) => setGreeting(e.target.value)} disabled={off} placeholder={t('greetingPlaceholder')} className={FIELD} data-greeting />
        <p className="mt-1 text-[11px] text-ink-3">{t('greetingHint')}</p>
      </div>
      <fieldset className="space-y-1.5" data-unknown-policy>
        <legend className="mb-1 text-[12.5px] font-medium text-ink">{t('unknownLabel')}</legend>
        {(['ignore', 'inbox'] as const).map((v) => (
          <label key={v} className="flex items-center gap-2 text-[13px] text-ink-2">
            <input type="radio" name={`${id}-unknown`} value={v} checked={unknown === v} onChange={() => setUnknown(v)} disabled={off} data-unknown={v} />
            {t(v === 'ignore' ? 'unknownIgnore' : 'unknownInbox')}
          </label>
        ))}
        <p className="text-[11px] text-ink-3">{t('unknownHint')}</p>
      </fieldset>
      <div className="divide-y divide-line rounded-lg border border-line px-3">
        <Toggle testId="voicemail" label={t('voicemailLabel')} hint={t('voicemailHint')} checked={voicemail} onChange={setVoicemail} disabled={off} />
        <Toggle testId="connectors" label={t('allowConnectorsLabel')} hint={t('allowConnectorsHint')} checked={connectors} onChange={setConnectors} disabled={off} />
        <Toggle testId="memory" label={t('allowMemoryLabel')} hint={t('allowMemoryHint')} checked={memory} onChange={setMemory} disabled={off} />
      </div>
      {error && <p role="alert" className="text-[12px] text-destructive" data-line-error>{error}</p>}
      <button type="submit" disabled={off} className={BTN} data-save-line>
        {saving && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
        {saving ? t('saving') : t('save')}
      </button>
    </form>
  );
}
