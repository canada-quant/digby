'use client';

/**
 * Account → Profile → Browser notifications (AGT-1 Web Push).
 *
 * Per-browser opt-in: the switch turns notifications on or off for THIS
 * browser only (each device opts in on its own). When on, Digby notifies the
 * person when it asks them a question, needs their approval, or finishes a run
 * they left running. The privacy note is always shown — a notification is
 * relayed by the browser vendor's push service, so it carries only a short
 * title, a generic line and a link to the chat. On a sovereign-profile
 * instance the note says so explicitly; push stays off until switched on.
 * Not rendered for child accounts (ProfileTab), and the server refuses them.
 */

import { useCallback, useEffect, useState } from 'react';
import { Bell, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { webPushApi, type WebPushConfig, type WebPushDevice } from '@/lib/api/web-push';
import {
  describeUserAgent,
  disableBrowserPush,
  enableBrowserPush,
  pushSupport,
  readBrowserPushEnv,
  readBrowserPushState,
  subscriptionBody,
  type EnableFailure,
  type PushSupport,
} from '@/lib/web-push';
import { useT } from '@/lib/i18n/client';
import { enCA } from '@/lib/i18n/catalogs/en-CA';
import type { MessageKey } from '@/lib/i18n/translate';

/** The English notes (SEC-8: the copy lives in the account catalog; the component renders the active locale's). */
export const PUSH_PRIVACY_NOTE = enCA.account.pushPrivacyNote;
export const PUSH_SOVEREIGN_NOTE = enCA.account.pushSovereignNote;

const SUPPORT_COPY: Record<Exclude<PushSupport, 'supported'>, MessageKey<'account'>> = {
  insecure: 'pushInsecure',
  'ios-install': 'pushIosInstall',
  unsupported: 'pushUnsupported',
};

const FAILURE_COPY: Record<EnableFailure, MessageKey<'account'>> = {
  ...SUPPORT_COPY,
  denied: 'pushDenied',
  dismissed: 'pushDismissed',
  unavailable: 'pushUnavailable',
  'no-worker': 'pushNoWorker',
  'push-service': 'pushServiceUnreachable',
  server: 'pushServerFailed',
};

export function BrowserNotificationsSection() {
  const t = useT('account');
  const [loading, setLoading] = useState(true);
  const [support, setSupport] = useState<PushSupport>('supported');
  const [config, setConfig] = useState<WebPushConfig | null>(null);
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>('default');
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [devices, setDevices] = useState<WebPushDevice[]>([]);
  const [thisDeviceId, setThisDeviceId] = useState<string | null>(null);

  const refreshDevices = useCallback(async () => {
    try { setDevices(await webPushApi.listDevices()); } catch { /* the list is informational */ }
  }, []);

  useEffect(() => {
    let alive = true;
    (async () => {
      const env = readBrowserPushEnv();
      const sup = pushSupport(env);
      let cfg: WebPushConfig | null = null;
      try { cfg = await webPushApi.getConfig(); } catch { /* shown as unavailable */ }
      const state = sup === 'supported' ? await readBrowserPushState(cfg?.publicKey ?? null, env) : null;
      // Self-heal: this browser is subscribed — make sure the server still has it.
      let id: string | null = null;
      if (state?.subscription && cfg?.available) {
        const body = subscriptionBody(state.subscription, env.userAgent);
        if (body) id = await webPushApi.subscribe(body).then((r) => r.id).catch(() => null);
      }
      if (!alive) return;
      setSupport(sup);
      setConfig(cfg);
      setPermission(state?.permission ?? 'unsupported');
      setOn(!!state?.subscription);
      setThisDeviceId(id);
      setLoading(false);
      void refreshDevices();
    })();
    return () => { alive = false; };
  }, [refreshDevices]);

  const toggle = async (next: boolean) => {
    setBusy(true);
    try {
      if (next) {
        const res = await enableBrowserPush(webPushApi);
        const env = readBrowserPushEnv();
        setPermission(env.notification?.permission ?? 'unsupported');
        if (res.ok) {
          setOn(true);
          setThisDeviceId(res.id);
          toast.success(t('notificationsOn'));
        } else {
          toast.error(t(FAILURE_COPY[res.reason]));
        }
      } else {
        await disableBrowserPush(webPushApi);
        setOn(false);
        setThisDeviceId(null);
        toast.success(t('notificationsOff'));
      }
    } finally {
      setBusy(false);
      void refreshDevices();
    }
  };

  const sendTest = async () => {
    setTesting(true);
    try {
      const r = await webPushApi.sendTest();
      if (r.sent > 0) toast.success(t('notificationsTestSent'));
      else toast.error(t('notificationsTestNothing'));
    } catch {
      toast.error(t('notificationsTestFailed'));
    } finally {
      setTesting(false);
    }
  };

  const removeDevice = async (id: string) => {
    try {
      await webPushApi.removeDevice(id);
      if (id === thisDeviceId) await toggle(false);
    } catch {
      toast.error(t('notificationsRemoveFailed'));
    }
    void refreshDevices();
  };

  const available = !!config?.available;
  const canToggle = !loading && support === 'supported' && available && permission !== 'denied';
  const statusKey = loading
    ? null
    : support !== 'supported'
      ? SUPPORT_COPY[support]
      : !available
        ? FAILURE_COPY.unavailable
        : permission === 'denied'
          ? FAILURE_COPY.denied
          : null;
  const status = statusKey ? t(statusKey) : null;

  return (
    <section className="rounded-xl border border-line bg-card p-6" data-testid="browser-notifications">
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <Bell className="size-4 text-ink mt-0.5 flex-shrink-0" />
          <div>
            <h3 className="text-sm font-semibold mb-0.5">{t('notificationsTitle')}</h3>
            <p className="text-xs text-ink-3 leading-relaxed">
              {t('notificationsHint')}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {(loading || busy) && <Loader2 className="size-3.5 animate-spin text-ink-3" aria-hidden />}
          <Switch
            aria-label={t('notificationsToggleAria')}
            data-testid="browser-notifications-toggle"
            checked={on}
            disabled={!canToggle || busy}
            onCheckedChange={(v) => void toggle(v)}
          />
        </div>
      </div>

      {status && (
        <p className="mt-3 text-xs text-warn-ink" data-testid="browser-notifications-status">{status}</p>
      )}

      {on && (
        <div className="mt-3">
          <Button variant="outline" size="sm" className="h-7 text-xs" disabled={testing} onClick={() => void sendTest()} data-testid="browser-notifications-test">
            {testing && <Loader2 className="size-3.5 animate-spin mr-1" />}
            {t('notificationsSendTest')}
          </Button>
        </div>
      )}

      <p className="mt-3 text-xs text-ink-3 leading-relaxed" data-testid="browser-notifications-privacy">{t('pushPrivacyNote')}</p>
      {config?.sovereign && (
        <p className="mt-2 text-xs text-ink-3 leading-relaxed" data-testid="browser-notifications-sovereign">{t('pushSovereignNote')}</p>
      )}

      {devices.length > 0 && (
        <div className="mt-4">
          <p className="text-xs font-medium text-ink-2 mb-1.5">{t('notificationsDevices')}</p>
          <ul className="space-y-1" data-testid="browser-notifications-devices">
            {devices.map((d) => (
              <li key={d.id} className="flex items-center justify-between gap-2 text-xs">
                <span className="text-ink-2">
                  {describeUserAgent(d.userAgent)}
                  {d.id === thisDeviceId && <span className="text-ink-3">{t('notificationsThisBrowser')}</span>}
                </span>
                <Button variant="ghost" size="sm" className="h-6 text-xs" onClick={() => void removeDevice(d.id)}>
                  {t('notificationsRemove')}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
