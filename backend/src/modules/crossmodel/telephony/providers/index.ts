/**
 * SUP-7 telephony — which adapter serves this instance, and the public URLs
 * the provider is told to call.
 *
 * URLs are built from the configured public origin (TELEPHONY_PUBLIC_URL /
 * SELFHOST_PUBLIC_URL) under /api/crossmodel, the path family the Caddy
 * entrypoint already sends to the backend (`reverse_proxy /api/*`; Caddy
 * proxies WebSocket upgrades transparently, so the media path needs no extra
 * matcher).
 */

import { telephonyConfig, type TelephonyConfig } from '../telephony-config';
import { createTelnyxAdapter } from './telnyx';
import { createTwilioAdapter } from './twilio';
import type { TelephonyProviderAdapter } from './types';

export const TELEPHONY_WEBHOOK_PREFIX = '/api/crossmodel/telephony/webhooks';
export const TELEPHONY_MEDIA_PREFIX = '/api/crossmodel/telephony/media';

export interface TelephonyUrls {
  twilioSms: string;
  twilioVoice: string;
  twilioStatus: string;
  twilioRecording: string;
  twilioSmsStatus: string;
  telnyx: string;
  mediaTwilio: string;
  mediaTelnyx: string;
}

export function telephonyUrls(base: string | null): TelephonyUrls | null {
  if (!base) return null;
  const wss = base.replace(/^http/, 'ws');
  return {
    twilioSms: `${base}${TELEPHONY_WEBHOOK_PREFIX}/twilio/sms`,
    twilioVoice: `${base}${TELEPHONY_WEBHOOK_PREFIX}/twilio/voice`,
    twilioStatus: `${base}${TELEPHONY_WEBHOOK_PREFIX}/twilio/status`,
    twilioRecording: `${base}${TELEPHONY_WEBHOOK_PREFIX}/twilio/recording`,
    twilioSmsStatus: `${base}${TELEPHONY_WEBHOOK_PREFIX}/twilio/sms-status`,
    telnyx: `${base}${TELEPHONY_WEBHOOK_PREFIX}/telnyx`,
    mediaTwilio: `${wss}${TELEPHONY_MEDIA_PREFIX}/twilio`,
    mediaTelnyx: `${wss}${TELEPHONY_MEDIA_PREFIX}/telnyx`,
  };
}

let injected: TelephonyProviderAdapter | null | undefined;
/** Tests only: force an adapter (null = none; undefined restores the env-built one). */
export function __setTelephonyProviderForTests(adapter: TelephonyProviderAdapter | null | undefined): void {
  injected = adapter;
}

/** The adapter for the configured provider, or null when telephony is off. */
export function telephonyProvider(cfg: TelephonyConfig = telephonyConfig()): TelephonyProviderAdapter | null {
  if (injected !== undefined) return injected;
  if (!cfg.enabled) return null;
  const urls = telephonyUrls(cfg.publicBaseUrl);
  if (cfg.provider === 'twilio' && cfg.twilio) {
    return createTwilioAdapter(cfg.twilio, { afterRecordUrl: () => (urls ? `${urls.twilioStatus}?step=after-record` : '') });
  }
  if (cfg.provider === 'telnyx' && cfg.telnyx) return createTelnyxAdapter(cfg.telnyx);
  return null;
}

/** The media WebSocket URL the provider connects to for this instance's provider. */
export function mediaUrlFor(cfg: TelephonyConfig, callToken: string): string | null {
  const urls = telephonyUrls(cfg.publicBaseUrl);
  if (!urls || !cfg.voiceReady) return null;
  // Twilio's <Stream url> takes no query string (the token rides a <Parameter>);
  // Telnyx carries it in client_state and, belt and braces, the query.
  return cfg.provider === 'twilio' ? urls.mediaTwilio : `${urls.mediaTelnyx}?token=${encodeURIComponent(callToken)}`;
}
