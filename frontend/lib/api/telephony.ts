/**
 * Phone calls and texts (SUP-7) — API client.
 *
 *   GET    /crossmodel/telephony/me                      → availability, my verified phone, my own line, usage
 *   POST   /crossmodel/telephony/me/phone/verify         → text a code { phone }
 *   POST   /crossmodel/telephony/me/phone/confirm        → { code }
 *   DELETE /crossmodel/telephony/me/phone                → remove my verified phone
 *   PUT    /crossmodel/telephony/me/line                 → my own line's settings
 *   GET    /crossmodel/telephony/me/activity             → calls and texts on my own line
 *   GET    /crossmodel/named-agents/:id/phone            → an agent's number, settings, activity
 *   PUT    /crossmodel/named-agents/:id/phone            → an agent's phone settings
 *   GET    /crossmodel/telephony/admin                   → admins: provider status, numbers, caps
 *   PUT    /crossmodel/telephony/admin/settings          → admins: caps, country allowlist, prices
 *   POST   /crossmodel/telephony/admin/numbers           → admins: register { e164, label? }
 *   PATCH  /crossmodel/telephony/admin/numbers/:id       → admins: { label?, assign? }
 *   DELETE /crossmodel/telephony/admin/numbers/:id       → admins: unregister
 *   GET    /crossmodel/telephony/admin/log?kind=         → admins: metadata-only log
 *
 * No route ever returns a provider credential.
 */

import apiClient from '../api-client';

export type TelephonyState = 'off' | 'airgap' | 'misconfigured' | 'ready';

export interface TelephonyStatus {
  state: TelephonyState;
  available: boolean;
  provider: 'twilio' | 'telnyx' | null;
  providerLabel: string | null;
  voiceReady: boolean;
}

export interface LineSettings {
  allowedCallers: string[];
  allowedTexters: string[];
  greeting: string;
  voicemailEnabled: boolean;
  unknownSenderPolicy: 'ignore' | 'inbox';
  allowConnectors: boolean;
  allowOwnerMemory: boolean;
}

export interface CallItem {
  id: string;
  kind: 'call';
  direction: 'inbound' | 'outbound';
  at: string;
  remote: string;
  callerKind: 'owner' | 'allowed' | 'unknown' | 'recipient';
  status: string;
  mode: 'agent' | 'voicemail' | 'declined';
  durationSec: number;
  costEstimateMicros: number;
  turns: number;
  chatId: string | null;
  transcript?: Array<{ speaker: 'caller' | 'agent' | 'system'; text: string; at: string }>;
}

export interface TextItem {
  id: string;
  kind: 'text';
  direction: 'inbound' | 'outbound';
  at: string;
  remote: string;
  senderKind: string | null;
  status: string;
  body: string | null;
  segments: number;
  costEstimateMicros: number;
  chatId: string | null;
}

export type PhoneActivityItem = CallItem | TextItem;

export interface MyPhone extends TelephonyStatus {
  isAdmin: boolean;
  verifiedPhone: string | null;
  pending: { phone: string; expiresAt: string } | null;
  line: { number: string; label: string; settings: LineSettings } | null;
  usage: { minutes: number; sms: number; minutesCap: number; smsCap: number } | null;
}

export interface AgentPhone extends TelephonyStatus {
  number: { number: string; label: string } | null;
  settings: LineSettings;
  verifiedPhone: boolean;
  activity: PhoneActivityItem[];
}

export interface TelephonyNumber {
  id: string;
  e164: string;
  display: string;
  provider: string;
  label: string;
  assignment: null | { kind: 'agent'; agentId: string; agentName: string; ownerEmail: string } | { kind: 'user'; userId: string; email: string };
  createdAt: string;
}

export interface TelephonySettings {
  userMonthlyMinutes: number;
  userMonthlySms: number;
  orgMonthlyMinutes: number | null;
  orgMonthlySms: number | null;
  countryAllowlist: string[];
  pricePerMinuteMicros: number;
  pricePerSmsMicros: number;
  pricesOverridden: boolean;
}

export interface TelephonyAdmin extends TelephonyStatus {
  missing: string[];
  publicUrl: string | null;
  webhooks: null | { messaging: string; voice: string; status?: string };
  numbers: TelephonyNumber[];
  settings: TelephonySettings;
}

export interface LogCall {
  id: string; at: string; direction: string; remote: string; callerKind: string; status: string; mode: string; durationSec: number; turns: number; costEstimateMicros: number; endReason: string | null;
}
export interface LogText {
  id: string; at: string; direction: string; remote: string; senderKind: string | null; status: string; segments: number; costEstimateMicros: number; keyword: string | null;
}

export type AssignInput = null | { kind: 'agent'; agentId: string } | { kind: 'user'; email: string };

const enc = encodeURIComponent;
const base = '/crossmodel/telephony';

export const telephonyApi = {
  me: async (): Promise<MyPhone> => (await apiClient.get(`${base}/me`)).data.data,
  startVerify: async (phone: string): Promise<{ phone: string; expiresInSeconds: number }> => (await apiClient.post(`${base}/me/phone/verify`, { phone })).data.data,
  confirmVerify: async (code: string): Promise<{ verifiedPhone: string }> => (await apiClient.post(`${base}/me/phone/confirm`, { code })).data.data,
  removePhone: async (): Promise<void> => { await apiClient.delete(`${base}/me/phone`); },
  updateMyLine: async (patch: Partial<LineSettings>): Promise<{ settings: LineSettings }> => (await apiClient.put(`${base}/me/line`, patch)).data.data,
  myActivity: async (): Promise<{ items: PhoneActivityItem[] }> => (await apiClient.get(`${base}/me/activity`)).data.data,
  agentPhone: async (agentId: string): Promise<AgentPhone> => (await apiClient.get(`/crossmodel/named-agents/${enc(agentId)}/phone`)).data.data,
  updateAgentPhone: async (agentId: string, patch: Partial<LineSettings>): Promise<{ settings: LineSettings }> =>
    (await apiClient.put(`/crossmodel/named-agents/${enc(agentId)}/phone`, patch)).data.data,
  admin: async (): Promise<TelephonyAdmin> => (await apiClient.get(`${base}/admin`)).data.data,
  updateSettings: async (patch: Partial<Omit<TelephonySettings, 'pricesOverridden' | 'pricePerMinuteMicros' | 'pricePerSmsMicros'>> & { pricePerMinuteMicros?: number | null; pricePerSmsMicros?: number | null }): Promise<TelephonySettings> =>
    (await apiClient.put(`${base}/admin/settings`, patch)).data.data,
  addNumber: async (input: { e164: string; label?: string }): Promise<TelephonyNumber> => (await apiClient.post(`${base}/admin/numbers`, input)).data.data,
  updateNumber: async (id: string, patch: { label?: string; assign?: AssignInput }): Promise<TelephonyNumber> =>
    (await apiClient.patch(`${base}/admin/numbers/${enc(id)}`, patch)).data.data,
  removeNumber: async (id: string): Promise<void> => { await apiClient.delete(`${base}/admin/numbers/${enc(id)}`); },
  log: async (kind: 'calls' | 'texts', before?: string | null): Promise<{ kind: string; items: Array<LogCall | LogText> }> =>
    (await apiClient.get(`${base}/admin/log?kind=${kind}${before ? `&before=${enc(before)}` : ''}`)).data.data,
};

/** The server's message for a failed request, else the fallback. */
export function telephonyErrorMessage(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown; details?: Array<{ message?: unknown }> } } })?.response?.data;
  if (data?.error === 'Validation error') {
    const detail = data.details?.find((d) => typeof d?.message === 'string')?.message;
    if (typeof detail === 'string' && detail) return detail;
  }
  if (typeof data?.error === 'string' && data.error) return data.error;
  return fallback;
}

/** A multi-line textarea of numbers → a clean list (the server normalises and validates). */
export function parseNumberLines(text: string): string[] {
  return text.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean).slice(0, 50);
}

/** Micro-dollars → a currency string (the caller's Intl formatter); under a cent shows "< 0.01". */
export function formatCost(micros: number, currency: (usd: number) => string = (n) => `US$${n.toFixed(2)}`): string {
  if (!micros) return currency(0);
  const usd = micros / 1_000_000;
  return usd < 0.01 ? `< ${currency(0.01)}` : currency(usd);
}
