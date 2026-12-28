/**
 * SUP-7 telephony — is a provider set up on this instance, and with what?
 *
 * OFF BY DEFAULT. Nothing here is required: with TELEPHONY_PROVIDER unset the
 * feature is off, every telephony webhook answers 503 and the UI says so. The
 * switch is the provider name itself, so there is no *_DISABLED kill switch to
 * register (platform/switch-registry.ts is untouched): unsetting
 * TELEPHONY_PROVIDER is the kill switch.
 *
 *   TELEPHONY_PROVIDER        twilio | telnyx (unset = off)
 *   TWILIO_ACCOUNT_SID        Twilio: the account (AC…)
 *   TWILIO_AUTH_TOKEN         Twilio: REST auth AND the webhook signing key (secret)
 *   TELNYX_API_KEY            Telnyx: REST bearer key (secret)
 *   TELNYX_PUBLIC_KEY         Telnyx: the base64 ed25519 webhook public key (Portal → Keys & Credentials)
 *   TELNYX_CONNECTION_ID      Telnyx: the Call Control application (voice) id
 *   TELNYX_MESSAGING_PROFILE_ID  Telnyx: optional messaging profile for sends
 *   TELEPHONY_PUBLIC_URL      the public https origin the provider calls (default SELFHOST_PUBLIC_URL)
 *
 * CREDENTIALS come from the environment or a MOUNTED SECRET FILE — `<NAME>_FILE`
 * pointing at a file holding the value (Docker / Kubernetes secrets) — and are
 * NEVER stored in the database or returned by any route.
 *
 * AIR-GAP (DIGBY_AIRGAP=1, AGT-7): a carrier is by definition outside the
 * network, so telephony is refused and hidden whatever else is set.
 *
 * Leaf: env + fs reads only (no prisma, no logger), so the dispatch seams and
 * jest graphs can import it.
 */

import { readFileSync } from 'fs';
import { airgapMode } from '../connectors/airgap';

export const TELEPHONY_PROVIDER_IDS = ['twilio', 'telnyx'] as const;
export type TelephonyProviderId = (typeof TELEPHONY_PROVIDER_IDS)[number];

export const PROVIDER_LABEL: Record<TelephonyProviderId, string> = { twilio: 'Twilio', telnyx: 'Telnyx' };

export function isTelephonyProviderId(v: unknown): v is TelephonyProviderId {
  return typeof v === 'string' && (TELEPHONY_PROVIDER_IDS as readonly string[]).includes(v);
}

/** A credential from the env, or from the file `<NAME>_FILE` names (a mounted secret). '' when neither. */
export function secretFromEnv(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const direct = String(env[name] ?? '').trim();
  if (direct) return direct;
  const file = String(env[`${name}_FILE`] ?? '').trim();
  if (!file) return '';
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

/** DIGBY_AIRGAP=1 — AGT-7's one runtime flag (connectors/airgap.ts, a pure leaf). */
export function isAirgapped(env: NodeJS.ProcessEnv = process.env): boolean {
  return airgapMode(env);
}

export interface TwilioCredentials { accountSid: string; authToken: string }
export interface TelnyxCredentials { apiKey: string; publicKey: string; connectionId: string; messagingProfileId: string }

export type TelephonyState = 'off' | 'airgap' | 'misconfigured' | 'ready';

export interface TelephonyConfig {
  state: TelephonyState;
  /** ready (a provider with every credential, not air-gapped). */
  enabled: boolean;
  provider: TelephonyProviderId | null;
  /** Env names that are missing (names only — never values). */
  missing: string[];
  /** The public https origin providers call, no trailing slash; null when none is set. */
  publicBaseUrl: string | null;
  /** Calls need a public https origin (Media Streams are wss only). */
  voiceReady: boolean;
  twilio: TwilioCredentials | null;
  telnyx: TelnyxCredentials | null;
}

function originOf(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

/** TELEPHONY_PUBLIC_URL, else SELFHOST_PUBLIC_URL, else the first FRONTEND_URL. */
export function telephonyPublicBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  return originOf(String(env.TELEPHONY_PUBLIC_URL ?? ''))
    ?? originOf(String(env.SELFHOST_PUBLIC_URL ?? ''))
    ?? originOf(String(env.FRONTEND_URL ?? '').split(',')[0] ?? '');
}

export function telephonyConfig(env: NodeJS.ProcessEnv = process.env): TelephonyConfig {
  const raw = String(env.TELEPHONY_PROVIDER ?? '').trim().toLowerCase();
  const publicBaseUrl = telephonyPublicBaseUrl(env);
  const base: Omit<TelephonyConfig, 'state' | 'enabled' | 'provider' | 'missing'> = {
    publicBaseUrl,
    voiceReady: false,
    twilio: null,
    telnyx: null,
  };
  if (isAirgapped(env)) return { ...base, state: 'airgap', enabled: false, provider: null, missing: [] };
  if (!raw) return { ...base, state: 'off', enabled: false, provider: null, missing: [] };
  if (!isTelephonyProviderId(raw)) {
    return { ...base, state: 'misconfigured', enabled: false, provider: null, missing: ['TELEPHONY_PROVIDER (twilio or telnyx)'] };
  }
  const missing: string[] = [];
  let twilio: TwilioCredentials | null = null;
  let telnyx: TelnyxCredentials | null = null;
  if (raw === 'twilio') {
    const accountSid = secretFromEnv('TWILIO_ACCOUNT_SID', env);
    const authToken = secretFromEnv('TWILIO_AUTH_TOKEN', env);
    if (!/^AC[0-9a-f]{32}$/i.test(accountSid)) missing.push('TWILIO_ACCOUNT_SID');
    if (!authToken) missing.push('TWILIO_AUTH_TOKEN');
    if (!missing.length) twilio = { accountSid, authToken };
  } else {
    const apiKey = secretFromEnv('TELNYX_API_KEY', env);
    const publicKey = secretFromEnv('TELNYX_PUBLIC_KEY', env);
    const connectionId = String(env.TELNYX_CONNECTION_ID ?? '').trim();
    const messagingProfileId = String(env.TELNYX_MESSAGING_PROFILE_ID ?? '').trim();
    if (!apiKey) missing.push('TELNYX_API_KEY');
    if (!publicKey || Buffer.from(publicKey, 'base64').length !== 32) missing.push('TELNYX_PUBLIC_KEY');
    if (!missing.length) telnyx = { apiKey, publicKey, connectionId, messagingProfileId };
  }
  if (missing.length) return { ...base, state: 'misconfigured', enabled: false, provider: raw, missing };
  const voiceReady = !!publicBaseUrl && publicBaseUrl.startsWith('https://') && (raw === 'twilio' || !!telnyx?.connectionId);
  return { ...base, state: 'ready', enabled: true, provider: raw, missing: [], voiceReady, twilio, telnyx };
}

/** Cheap sync check for the run seams: a provider is configured (not air-gapped). */
export function telephonyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return telephonyConfig(env).enabled;
}

/** Days call transcripts and text bodies are kept (TELEPHONY_TRANSCRIPT_RETENTION_DAYS; 0 = keep; default 90). */
export function transcriptRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = String(env.TELEPHONY_TRANSCRIPT_RETENTION_DAYS ?? '').trim();
  if (!raw) return 90;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 3650 ? n : 90;
}

export type OwnerVoiceToolsMode = 'off' | 'calendar_notes';

/**
 * SystemSetting key for the instance-level opt-in to bounded read-only
 * calendar/notes lookups on owner-matched inbound phone calls.
 *
 * Stored in `system_settings` (configurable via `PUT /api/digby/telephony/admin/settings`
 * across self-host Docker Compose, published, air-gap, Helm, and Digby Lite
 * without extra compose env vars) and further gated per line by
 * `TelephonyLineSettings.allowConnectors === true` so each owner consents for
 * their own line.
 *
 * OFF BY DEFAULT: carrier caller ID can be spoofed, so calls remain 100%
 * tool-less unless BOTH the instance admin sets `ownerVoiceTools: 'calendar_notes'`
 * AND the line owner enables `allowConnectors: true` on that line. Even when
 * opted in, mailbox (Gmail), personal memory, and all write tools remain
 * strictly forbidden on the phone channel.
 */
export const TELEPHONY_OWNER_VOICE_TOOLS_SETTING = 'telephony.owner_voice_tools';

export function parseOwnerVoiceToolsMode(raw: unknown): OwnerVoiceToolsMode {
  return String(raw ?? '').trim().toLowerCase() === 'calendar_notes' ? 'calendar_notes' : 'off';
}
