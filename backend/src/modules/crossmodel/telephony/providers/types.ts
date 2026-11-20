/**
 * SUP-7 telephony — the PROVIDER ABSTRACTION.
 *
 * Everything carrier-specific sits behind one interface, so the rest of the
 * telephony module (routing, the outbound gate, the voice pipeline) never
 * names Twilio or Telnyx:
 *
 *   webhooks   verify (signature + timestamp), parse a text, parse a call
 *              event, and answer a call event (TwiML for Twilio; REST call
 *              commands for Telnyx — `respondToCall` hides the difference);
 *   REST       send a text, place a call, end / redirect a call, check that a
 *              number exists in the account, fetch and delete a voicemail
 *              recording;
 *   media      the WebSocket framing of the call's audio (8 kHz μ-law both
 *              ways): parse what the provider sends, encode audio / clear /
 *              mark messages back.
 *
 * ADDING A SIP TRUNK LATER: a `sip` adapter implements the same interface. Its
 * webhooks come from the SIP gateway (or a small sidecar that bridges SIP/RTP
 * to this WebSocket framing — the voice pipeline only needs μ-law frames in and
 * out, a clear and a mark); `sendSms` refuses (most trunks carry no SMS), and
 * `lookupNumber` reads the trunk's DID list. Register it in providers/index.ts
 * and add 'sip' to TELEPHONY_PROVIDER_IDS. Nothing else changes.
 *
 * Credentials are passed in from telephony-config.ts at construction — the
 * adapter never reads the database.
 */

import type { FormParams } from '../signatures';

/** What a verified webhook hands an adapter. */
export interface WebhookRequest {
  /** The public URL the provider requested (scheme, host, path, query). */
  url: string;
  method: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
}

export type VerifyResult =
  | { ok: true; replayKey: string; form?: FormParams; json?: any }
  | { ok: false; status: 401 | 403; reason: string };

export interface InboundSms {
  providerMessageId: string;
  from: string;
  to: string;
  text: string;
  segments: number;
  /** The carrier already handled a STOP / START / HELP keyword and replied itself. */
  providerHandledKeyword: 'STOP' | 'START' | 'HELP' | null;
}

export type SmsStatusEvent = { providerMessageId: string; status: 'sent' | 'delivered' | 'failed' | 'undelivered'; errorCode?: string | null };

export type CallEventKind = 'incoming' | 'answered' | 'speak_ended' | 'recording' | 'ended' | 'status' | 'stream' | 'other';

export interface CallEvent {
  kind: CallEventKind;
  providerCallId: string;
  /** E.164 as the provider gave it. */
  from: string;
  to: string;
  direction: 'inbound' | 'outbound';
  /** Provider status word (ringing, in-progress, completed, busy, no-answer, failed, canceled). */
  status?: string;
  durationSec?: number;
  recording?: { id: string; url: string; durationSec?: number };
  /** Opaque state Digby attached to the call (Telnyx client_state), decoded. */
  clientState?: Record<string, unknown> | null;
  /** Dedupe key for the event (Telnyx event id; Twilio CallSid + status). */
  eventId: string;
}

/** How Digby answers an incoming call. */
export type CallPlan =
  | { mode: 'agent'; callToken: string; mediaUrl: string; callRowId: string }
  | { mode: 'voicemail'; sayText: string; language: string; callRowId: string; recordingStatusUrl: string; maxSeconds: number }
  | { mode: 'decline'; sayText: string; language: string; callRowId: string };

/** The HTTP reply to the provider's webhook. */
export interface WebhookReply {
  status: number;
  contentType: string;
  body: string;
}

export interface SendSmsInput { from: string; to: string; text: string; statusCallbackUrl?: string | null }
export interface PlaceCallInput {
  from: string;
  to: string;
  callToken: string;
  callRowId: string;
  mediaUrl: string;
  statusCallbackUrl: string;
  timeoutSec: number;
}

export interface NumberLookup { exists: boolean; providerNumberId?: string | null }

/** One parsed media-stream message from the provider. */
export type MediaInbound =
  | { kind: 'connected' }
  | { kind: 'start'; streamId: string; providerCallId: string; callToken: string | null }
  | { kind: 'media'; payload: Buffer; track: string }
  | { kind: 'mark'; name: string }
  | { kind: 'dtmf'; digit: string }
  | { kind: 'stop' }
  | { kind: 'error'; detail: string }
  | { kind: 'other' };

export interface MediaCodec {
  parse(message: string): MediaInbound | null;
  /** Play μ-law audio (any length the provider accepts per message). */
  audio(streamId: string, mulaw: Buffer): string;
  clear(streamId: string): string;
  mark(streamId: string, name: string): string;
}

export interface TelephonyProviderAdapter {
  id: 'twilio' | 'telnyx';
  label: string;
  verifyWebhook(req: WebhookRequest): VerifyResult;
  parseSms(v: Extract<VerifyResult, { ok: true }>): InboundSms | null;
  parseSmsStatus(v: Extract<VerifyResult, { ok: true }>): SmsStatusEvent | null;
  parseCallEvent(v: Extract<VerifyResult, { ok: true }>): CallEvent | null;
  /** Answer a call event according to the plan (TwiML for Twilio; REST commands for Telnyx, then an empty 200). */
  respondToCall(event: CallEvent, plan: CallPlan): Promise<WebhookReply>;
  /**
   * A follow-up event (answered, speak ended) of a call Digby answers in
   * voicemail / decline mode: Telnyx chains its commands here (speak, then
   * record or hang up); Twilio did it all in the first TwiML and just acks.
   */
  continueCall(event: CallEvent, plan: CallPlan): Promise<WebhookReply>;
  /** The empty acknowledgement for any other event. */
  ack(): WebhookReply;
  sendSms(input: SendSmsInput): Promise<{ providerMessageId: string }>;
  placeCall(input: PlaceCallInput): Promise<{ providerCallId: string }>;
  /** Move a live call to voicemail (the provider's own voice speaks, then records). */
  redirectToVoicemail(providerCallId: string, plan: Extract<CallPlan, { mode: 'voicemail' }>): Promise<void>;
  hangup(providerCallId: string): Promise<void>;
  lookupNumber(e164: string): Promise<NumberLookup>;
  fetchRecording(ref: { id: string; url: string }): Promise<{ audio: Buffer; mimeType: string }>;
  deleteRecording(ref: { id: string; url: string }): Promise<void>;
  media: MediaCodec;
}

/** The HTTP client adapters use (tests replace it; no live provider call ever runs in tests). */
export interface HttpClient {
  request(input: { method: 'GET' | 'POST' | 'DELETE'; url: string; headers: Record<string, string>; body?: string; responseType?: 'json' | 'arraybuffer' }): Promise<{ status: number; data: any; headers?: Record<string, string> }>;
}

export class ProviderError extends Error {
  constructor(public readonly status: number, message: string, public readonly code: string | null = null) {
    super(message);
    this.name = 'ProviderError';
  }
}
