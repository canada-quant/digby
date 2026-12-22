/**
 * AGT-2 — WhatsApp over the Meta Cloud API.
 *
 * Inbound: Meta's webhook.
 *   GET  …?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…  → echo the
 *        challenge when the token equals WHATSAPP_VERIFY_TOKEN (the one-time
 *        subscription handshake in the Meta app dashboard);
 *   POST the change notification, signed `X-Hub-Signature-256: sha256=<hex>`
 *        (HMAC-SHA256 of the raw body with WHATSAPP_APP_SECRET).
 * Only `messages` changes addressed to OUR phone number id are taken; status
 * receipts (sent/delivered/read) and reactions are ignored. Text, button and
 * interactive replies become text; image / document / audio / video / sticker
 * become an attachment entry (type, filename, media id) plus the caption as
 * text — the media bytes are NOT downloaded (that needs two more Graph calls
 * and a media store; out of scope for this cut, stated in the docs).
 *
 * Reply: POST https://graph.facebook.com/<ver>/<phone-number-id>/messages with
 * WHATSAPP_TOKEN, `context.message_id` quoting the message being answered.
 * Business-initiated messages outside the 24-hour customer-service window
 * need approved templates; every reply here answers a message the person just
 * sent, so it is inside the window unless a run takes a day.
 */

import axios from 'axios';
import logger from '../../../../utils/logger';
import type { InboundAttachment, InboundMessage } from '../inbound.types';
import { normalizeGroupId } from '../group-privacy';
import { splitForChannel } from './slack';

export const GRAPH_API = 'https://graph.facebook.com/v21.0';
export const WHATSAPP_CHUNK = 4000; // hard limit 4096

export function whatsappInboundConfig(env: NodeJS.ProcessEnv = process.env): {
  token: string; phoneNumberId: string; appSecret: string; verifyToken: string; missing: string[];
} {
  const token = (env.WHATSAPP_TOKEN ?? '').trim();
  const phoneNumberId = (env.WHATSAPP_PHONE_NUMBER_ID ?? '').trim();
  const appSecret = (env.WHATSAPP_APP_SECRET ?? '').trim();
  const verifyToken = (env.WHATSAPP_VERIFY_TOKEN ?? '').trim();
  const missing = [
    ...(token ? [] : ['WHATSAPP_TOKEN']),
    ...(phoneNumberId ? [] : ['WHATSAPP_PHONE_NUMBER_ID']),
    ...(appSecret ? [] : ['WHATSAPP_APP_SECRET']),
    ...(verifyToken ? [] : ['WHATSAPP_VERIFY_TOKEN']),
  ];
  return { token, phoneNumberId, appSecret, verifyToken, missing };
}

const MEDIA_TYPES = ['image', 'document', 'audio', 'video', 'sticker'] as const;

function textAndAttachments(m: any): { text: string; attachments: InboundAttachment[] } | null {
  const type = String(m?.type ?? '');
  if (type === 'text') return { text: String(m.text?.body ?? ''), attachments: [] };
  if (type === 'button') return { text: String(m.button?.text ?? m.button?.payload ?? ''), attachments: [] };
  if (type === 'interactive') {
    const r = m.interactive?.button_reply ?? m.interactive?.list_reply;
    return { text: String(r?.title ?? ''), attachments: [] };
  }
  if (type === 'location') {
    const l = m.location ?? {};
    return { text: `📍 ${[l.name, l.address].filter(Boolean).join(', ')} (${l.latitude}, ${l.longitude})`.trim(), attachments: [] };
  }
  if ((MEDIA_TYPES as readonly string[]).includes(type)) {
    const media = m[type] ?? {};
    const mime = String(media.mime_type ?? 'application/octet-stream').split(';')[0].trim();
    return {
      text: String(media.caption ?? ''),
      attachments: [{
        filename: String(media.filename ?? `${type}.${mime.split('/')[1] ?? 'bin'}`),
        contentType: mime,
        ...(media.id ? { providerId: String(media.id) } : {}),
      }],
    };
  }
  return null; // reaction, unsupported, system, ephemeral, …
}

/** Parse a VERIFIED change notification into inbound messages. Pure. */
export function parseWhatsAppWebhook(body: any, ourPhoneNumberId: string, now = new Date()): InboundMessage[] {
  const out: InboundMessage[] = [];
  if (!body || body.object !== 'whatsapp_business_account' || !Array.isArray(body.entry)) return out;
  for (const entry of body.entry) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      if (change?.field !== 'messages') continue;
      const value = change.value ?? {};
      const phoneNumberId = String(value.metadata?.phone_number_id ?? '');
      if (!phoneNumberId || (ourPhoneNumberId && phoneNumberId !== ourPhoneNumberId)) continue;
      const names = new Map<string, string>();
      for (const c of Array.isArray(value.contacts) ? value.contacts : []) {
        if (c?.wa_id) names.set(String(c.wa_id), String(c.profile?.name ?? ''));
      }
      for (const m of Array.isArray(value.messages) ? value.messages : []) {
        const from = String(m?.from ?? '');
        const id = String(m?.id ?? '');
        if (!/^\d{5,15}$/.test(from) || !id) continue;
        const content = textAndAttachments(m);
        if (!content) continue;
        const ts = Number(m.timestamp);
        const name = names.get(from) || '';
        const rawGroupId =
          typeof m?.group_id === 'string' && m.group_id.trim()
            ? normalizeGroupId(m.group_id)
            : typeof m?.context?.group_id === 'string' && m.context.group_id.trim()
              ? normalizeGroupId(m.context.group_id)
              : '';
        const hasGroupField = Boolean(m?.group_id || m?.context?.group_id);
        const isGroup = hasGroupField;
        out.push({
          channel: 'whatsapp',
          providerMessageId: id,
          externalThreadId: isGroup ? `group:${rawGroupId || 'unknown'}` : from,
          externalUserId: from,
          ...(name ? { senderLabel: name } : {}),
          text: content.text,
          ...(content.attachments.length ? { attachments: content.attachments } : {}),
          receivedAt: Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000) : now,
          replyTarget: isGroup
            ? { channel: 'whatsapp', to: rawGroupId, phoneNumberId, contextMessageId: id, isGroup: true, ...(rawGroupId ? { groupId: rawGroupId } : {}) }
            : { channel: 'whatsapp', to: from, phoneNumberId, contextMessageId: id },
          threadLabel: isGroup ? (rawGroupId ? `Group ${rawGroupId}` : 'WhatsApp group') : (name || `+${from}`),
          isPublic: isGroup,
          ...(isGroup ? { isGroup: true, ...(rawGroupId ? { groupId: rawGroupId } : {}) } : {}),
          unknownSenderPolicy: isGroup ? 'ignore' : 'hint',
        });
      }
    }
  }
  return out;
}

/** Send a text reply (quoting the message answered). True only when Meta accepted every chunk. */
export async function whatsappSend(
  target: { to: string; phoneNumberId: string; contextMessageId?: string; isGroup?: boolean },
  text: string,
): Promise<boolean> {
  const { token } = whatsappInboundConfig();
  if (!token || !target.to) return false;
  const chunks = splitForChannel(String(text ?? ''), WHATSAPP_CHUNK);
  for (let i = 0; i < chunks.length; i++) {
    try {
      await axios.post(
        `${GRAPH_API}/${encodeURIComponent(target.phoneNumberId)}/messages`,
        {
          messaging_product: 'whatsapp',
          recipient_type: target.isGroup ? 'group' : 'individual',
          to: target.to,
          type: 'text',
          text: { preview_url: false, body: chunks[i] },
          ...(i === 0 && target.contextMessageId ? { context: { message_id: target.contextMessageId } } : {}),
        },
        { headers: { Authorization: `Bearer ${token}` }, timeout: 15_000 },
      );
    } catch (err: any) {
      const detail = err?.response?.data?.error?.message ?? err?.message ?? err;
      logger.warn(`inbound whatsapp: send failed: ${String(detail).slice(0, 200)}`);
      return false;
    }
  }
  return true;
}

/**
 * Fail-open enrichment of WhatsApp Cloud API voice/audio attachments into
 * transcripts via Graph media resolution + ASR. No-ops when no audio attachments
 * or token/ASR unavailable.
 */
export async function enrichWhatsAppInboundMedia(
  msg: InboundMessage,
  deps?: import('../inbound-media').InboundMediaDeps,
): Promise<InboundMessage> {
  if (!msg.attachments?.length) return msg;
  const { isAudioAttachment, mergeVoiceTranscriptIntoText, transcribeInboundAudioAttachments } = await import('../inbound-media');
  if (!msg.attachments.some(isAudioAttachment)) return msg;
  const { token } = whatsappInboundConfig();
  if (!token && !deps?.fetchWhatsAppMeta) return msg;
  try {
    const res = await transcribeInboundAudioAttachments({
      channel: 'whatsapp',
      attachments: msg.attachments,
      authToken: token || 'injected',
      deps,
    });
    if (!res.combinedText) return msg;
    return { ...msg, text: mergeVoiceTranscriptIntoText(msg.text, res.combinedText) };
  } catch (err: any) {
    logger.warn(`inbound whatsapp: voice media enrichment failed (fail-open): ${err?.message ?? err}`);
    return msg;
  }
}
