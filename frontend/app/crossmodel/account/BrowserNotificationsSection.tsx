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

export const PUSH_PRIVACY_NOTE =
  'A notification carries only a short title, a generic line and a link to the chat — never your messages or what Digby found. It is relayed by your browser vendor’s push service (Google, Mozilla, Apple or Microsoft).';
export const PUSH_SOVEREIGN_NOTE =
  'This instance runs the sovereign profile: browser notifications stay off unless you turn them on here, and each one leaves through your browser vendor’s push service with that minimal payload.';

const SUPPORT_COPY: Record<Exclude<PushSupport, 'supported'>, string> = {
  insecure: 'Browser notifications need a secure connection. Open Digby over HTTPS (or on localhost) to turn them on.',
  'ios-install': 'On iPhone and iPad, add Digby to your Home Screen (Share → Add to Home Screen), then turn this on from the installed app.',
  unsupported: 'This browser does not support web notifications.',
};

const FAILURE_COPY: Record<EnableFailure, string> = {
  ...SUPPORT_COPY,
  denied: 'Notifications are blocked for this site. Allow them in your browser’s site settings, then try again.',
  dismissed: 'Notifications were not allowed.',
  unavailable: 'Browser notifications are not available on this server right now.',
  'no-worker': 'Digby’s background worker is not running yet — reload the page and try again.',
  'push-service': 'Your browser could not reach its push service. On an offline or air-gapped network, browser notifications are not available.',
  server: 'Could not save this browser — try again.',
};

export function BrowserNotificationsSection() {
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
          toast.success('Browser notifications are on for this device.');
        } else {
          toast.error(FAILURE_COPY[res.reason]);
        }
      } else {
        await disableBrowserPush(webPushApi);
        setOn(false);
        setThisDeviceId(null);
        toast.success('Browser notifications are off for this device.');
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
      if (r.sent > 0) toast.success('Test sent — check your notifications.');
      else toast.error('Nothing was delivered. If this server cannot reach the internet, browser notifications are not available here.');
    } catch {
      toast.error('Could not send a test — wait a few seconds and try again.');
    } finally {
      setTesting(false);
    }
  };

  const removeDevice = async (id: string) => {
    try {
      await webPushApi.removeDevice(id);
      if (id === thisDeviceId) await toggle(false);
    } catch {
      toast.error('Could not remove that device.');
    }
    void refreshDevices();
  };

  const available = !!config?.available;
  const canToggle = !loading && support === 'supported' && available && permission !== 'denied';
  const status = loading
    ? null
    : support !== 'supported'
      ? SUPPORT_COPY[support]
      : !available
        ? FAILURE_COPY.unavailable
        : permission === 'denied'
          ? FAILURE_COPY.denied
          : null;

  return (
    <section className="rounded-xl border border-line bg-card p-6" data-testid="browser-notifications">
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <Bell className="size-4 text-ink mt-0.5 flex-shrink-0" />
          <div>
            <h3 className="text-sm font-semibold mb-0.5">Browser notifications</h3>
            <p className="text-xs text-ink-3 leading-relaxed">
              Get a notification on this device when Digby asks you a question, needs your approval, or finishes a run you left running.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {(loading || busy) && <Loader2 className="size-3.5 animate-spin text-ink-3" aria-hidden />}
          <Switch
            aria-label="Browser notifications on this device"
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
            Send a test
          </Button>
        </div>
      )}

      <p className="mt-3 text-xs text-ink-3 leading-relaxed" data-testid="browser-notifications-privacy">{PUSH_PRIVACY_NOTE}</p>
      {config?.sovereign && (
        <p className="mt-2 text-xs text-ink-3 leading-relaxed" data-testid="browser-notifications-sovereign">{PUSH_SOVEREIGN_NOTE}</p>
      )}

      {devices.length > 0 && (
        <div className="mt-4">
          <p className="text-xs font-medium text-ink-2 mb-1.5">Devices with notifications on</p>
          <ul className="space-y-1" data-testid="browser-notifications-devices">
            {devices.map((d) => (
              <li key={d.id} className="flex items-center justify-between gap-2 text-xs">
                <span className="text-ink-2">
                  {describeUserAgent(d.userAgent)}
                  {d.id === thisDeviceId && <span className="text-ink-3"> · this browser</span>}
                </span>
                <Button variant="ghost" size="sm" className="h-6 text-xs" onClick={() => void removeDevice(d.id)}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
