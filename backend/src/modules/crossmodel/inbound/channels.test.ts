/**
 * AGT-2 — each channel's provider parsing (over recorded-shape payloads in
 * __fixtures__/) and its send path (axios mocked — no live account here).
 */
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockPost: jest.Mock = jest.fn();
const mockPatch: jest.Mock = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { post: (...a: any[]) => mockPost(...a), patch: (...a: any[]) => mockPatch(...a) } }));
const mockDiscordBotSend: jest.Mock = jest.fn(async () => 'ok');
jest.mock('../discord/discord-mcp', () => ({ __esModule: true, sendMessage: (...a: any[]) => mockDiscordBotSend(...a) }));
const mockSendDigbyEmail: jest.Mock = jest.fn(async () => ({ ok: true, messageId: '<x@y>', from: 'digby@example.test' }));
jest.mock('../email/digby-email.service', () => ({ __esModule: true, sendDigbyEmail: (...a: any[]) => mockSendDigbyEmail(...a) }));

import { readFileSync } from 'fs';
import { join } from 'path';
import { escapeSlackText, parseSlackEvent, slackMarkupToText, slackPostMessage, splitForChannel, stripLeadingMentions } from './channels/slack';
import { discordReply, parseDiscordInteraction, EPHEMERAL } from './channels/discord';
import { parseWhatsAppWebhook, whatsappSend } from './channels/whatsapp';
import { emailReply, isAutomatedMail, parseInboundEmail, senderAllowed } from './channels/email';
import { parseAgentInbound } from './channels/imessage';
import { parseEmail } from './mime';

const json = (name: string) => JSON.parse(readFileSync(join(__dirname, '__fixtures__', name), 'utf8'));
const eml = (name: string) => readFileSync(join(__dirname, '__fixtures__', name));
const NOW = new Date('2026-11-19T18:00:00.000Z');

beforeEach(() => {
  jest.clearAllMocks();
  process.env.SLACK_BOT_TOKEN = 'xoxb-test-bot-token';
  process.env.WHATSAPP_TOKEN = 'test-whatsapp-token';
});
afterAll(() => { delete process.env.SLACK_BOT_TOKEN; delete process.env.WHATSAPP_TOKEN; });

describe('Slack Events API', () => {
  it('url_verification → the challenge', () => {
    expect(parseSlackEvent({ type: 'url_verification', challenge: 'c-123', token: 't' })).toEqual({ kind: 'challenge', challenge: 'c-123' });
  });

  it('app_mention in a thread → one message, threaded reply under the thread root, public, mention + markup cleaned', () => {
    const r = parseSlackEvent(json('slack-app-mention.json'), NOW);
    expect(r.kind).toBe('message');
    if (r.kind !== 'message') return;
    expect(r.message).toMatchObject({
      channel: 'slack',
      providerMessageId: 'T0TEAM001:C0CHAN001:1763572800.000200',
      externalThreadId: 'T0TEAM001:C0CHAN001:1763572700.000100',
      externalUserId: 'T0TEAM001:U0USER001',
      text: 'what changed in the Q3 plan? see the plan (https://example.com/plan) and #general',
      replyTarget: { channel: 'slack', teamId: 'T0TEAM001', channelId: 'C0CHAN001', threadTs: '1763572700.000100', isDm: false },
      isPublic: true,
      unknownSenderPolicy: 'ignore',
    });
  });

  it('message.im → a DM message (hint policy for strangers), top-level reply when not in a thread', () => {
    const r = parseSlackEvent(json('slack-message-im.json'), NOW);
    if (r.kind !== 'message') throw new Error('expected a message');
    expect(r.message.externalThreadId).toBe('T0TEAM001:D0DMCHAN01');
    expect(r.message.replyTarget).toEqual({ channel: 'slack', teamId: 'T0TEAM001', channelId: 'D0DMCHAN01', threadTs: '', isDm: true });
    expect(r.message.isPublic).toBe(false);
    expect(r.message.unknownSenderPolicy).toBe('hint');
    expect(r.message.text).toBe('pair ABCD2345');
  });

  it('ignores bot messages, subtypes, the bot itself and channel chatter that is not a mention', () => {
    expect(parseSlackEvent(json('slack-bot-message.json')).kind).toBe('ignore');
    const im = json('slack-message-im.json');
    expect(parseSlackEvent({ ...im, event: { ...im.event, subtype: 'message_changed' } }).kind).toBe('ignore');
    expect(parseSlackEvent({ ...im, event: { ...im.event, user: 'U0BOT0001' } }).kind).toBe('ignore');
    expect(parseSlackEvent({ ...im, event: { ...im.event, channel_type: 'channel' } }).kind).toBe('ignore');
    expect(parseSlackEvent({ type: 'event_callback' }).kind).toBe('ignore');
    expect(parseSlackEvent(null).kind).toBe('ignore');
  });

  it('a mention inside a DM and the matching message.im share one dedupe key', () => {
    const im = json('slack-message-im.json');
    const a = parseSlackEvent(im);
    const b = parseSlackEvent({ ...im, event: { ...im.event, type: 'app_mention', channel_type: undefined } });
    if (a.kind !== 'message' || b.kind !== 'message') throw new Error('expected messages');
    expect(a.message.providerMessageId).toBe(b.message.providerMessageId);
  });

  it('markup helpers', () => {
    expect(stripLeadingMentions('<@U1> <@U2|digby>, hi')).toBe('hi');
    expect(slackMarkupToText('&lt;b&gt; <!channel>')).toBe('<b> @channel');
    expect(escapeSlackText('<!channel> & <@U1>')).toBe('&lt;!channel&gt; &amp; &lt;@U1&gt;');
    expect(splitForChannel('a'.repeat(10), 4)).toEqual(['aaaa', 'aaaa', 'aa']);
  });

  it('chat.postMessage: threaded, escaped, bot token, ok:false is a failure', async () => {
    mockPost.mockResolvedValue({ data: { ok: true } });
    expect(await slackPostMessage({ channelId: 'C0CHAN001', threadTs: '1.2' }, 'hi <!everyone>')).toBe(true);
    expect(mockPost).toHaveBeenCalledWith(
      'https://slack.com/api/chat.postMessage',
      expect.objectContaining({ channel: 'C0CHAN001', thread_ts: '1.2', text: 'hi &lt;!everyone&gt;' }),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer xoxb-test-bot-token' }) }),
    );
    mockPost.mockResolvedValueOnce({ data: { ok: false, error: 'channel_not_found' } });
    expect(await slackPostMessage({ channelId: 'C0X' }, 'x')).toBe(false);
    delete process.env.SLACK_BOT_TOKEN;
    expect(await slackPostMessage({ channelId: 'C0X' }, 'x')).toBe(false); // off when unconfigured
  });
});

describe('Discord interactions', () => {
  it('PING → pong; a command with no prompt → usage', () => {
    expect(parseDiscordInteraction({ type: 1 })).toEqual({ kind: 'pong' });
    const cmd = json('discord-slash-command.json');
    expect(parseDiscordInteraction({ ...cmd, data: { ...cmd.data, options: [] } }).kind).toBe('usage');
  });

  it('/digby prompt in a server channel → a public message keyed by the interaction id, one chat per channel', () => {
    const r = parseDiscordInteraction(json('discord-slash-command.json'), NOW);
    if (r.kind !== 'message') throw new Error('expected a message');
    expect(r.pairing).toBe(false);
    expect(r.message).toMatchObject({
      channel: 'discord',
      providerMessageId: '1300000000000000400',
      externalThreadId: '1300000000000000100:1300000000000000200',
      externalUserId: '1300000000000000500',
      senderLabel: '@Ana',
      text: 'Summarise the last release notes',
      threadLabel: '#general',
      isPublic: true,
      unknownSenderPolicy: 'always',
    });
    expect(r.message.replyTarget).toEqual({
      channel: 'discord', applicationId: '1300000000000000001', interactionToken: 'test-interaction-token-guild',
      channelId: '1300000000000000200', isGuild: true, tokenExpiresAt: NOW.getTime() + 15 * 60 * 1000,
    });
  });

  it('"Ask Digby" message command in a DM → the target message text, private', () => {
    const r = parseDiscordInteraction(json('discord-message-command.json'), NOW);
    if (r.kind !== 'message') throw new Error('expected a message');
    expect(r.message.text).toBe('Can someone explain what an idempotency key is?');
    expect(r.message.externalThreadId).toBe('dm:1300000000000000600');
    expect(r.message.isPublic).toBe(false);
  });

  it('/digby pair:<code> → a pairing message', () => {
    const cmd = json('discord-slash-command.json');
    const r = parseDiscordInteraction({ ...cmd, data: { ...cmd.data, options: [{ name: 'pair', type: 3, value: 'abcd-2345' }] } });
    if (r.kind !== 'message') throw new Error('expected a message');
    expect(r.pairing).toBe(true);
    expect(r.message.text).toBe('pair abcd-2345');
  });

  it('reply edits @original then follows up the overflow, never pinging anyone; an expired token falls back to the bot', async () => {
    mockPatch.mockResolvedValue({});
    mockPost.mockResolvedValue({});
    const target = { applicationId: 'app1', interactionToken: 'tok1', channelId: 'ch1', tokenExpiresAt: Date.now() + 60_000 };
    expect(await discordReply(target, `${'x'.repeat(1900)} ${'y'.repeat(10)}`)).toBe(true);
    expect(mockPatch).toHaveBeenCalledWith('https://discord.com/api/v10/webhooks/app1/tok1/messages/@original', expect.objectContaining({ allowed_mentions: { parse: [] } }), expect.anything());
    expect(mockPost).toHaveBeenCalledWith('https://discord.com/api/v10/webhooks/app1/tok1', { content: 'y'.repeat(10), allowed_mentions: { parse: [] } }, expect.anything());
    expect(await discordReply({ ...target, tokenExpiresAt: Date.now() - 1 }, 'late answer')).toBe(true);
    expect(mockDiscordBotSend).toHaveBeenCalledWith('ch1', 'late answer');
    expect(EPHEMERAL).toBe(64);
  });
});

describe('WhatsApp Cloud API', () => {
  it('a text message → one inbound message quoting it in the reply', () => {
    const [m, ...rest] = parseWhatsAppWebhook(json('whatsapp-text.json'), '200000000000001', NOW);
    expect(rest).toHaveLength(0);
    expect(m).toMatchObject({
      channel: 'whatsapp', providerMessageId: 'wamid.TEST0001', externalThreadId: '15551234567', externalUserId: '15551234567',
      senderLabel: 'Ana', text: 'What time is my dentist appointment?', unknownSenderPolicy: 'hint',
      replyTarget: { channel: 'whatsapp', to: '15551234567', phoneNumberId: '200000000000001', contextMessageId: 'wamid.TEST0001' },
    });
    expect(m.receivedAt.toISOString()).toBe(new Date(1763573100 * 1000).toISOString());
  });

  it('media → caption as text + an attachment entry (bytes not downloaded)', () => {
    const [m] = parseWhatsAppWebhook(json('whatsapp-image.json'), '200000000000001', NOW);
    expect(m.text).toBe('Is this rash serious?');
    expect(m.attachments).toEqual([{ filename: 'image.jpeg', contentType: 'image/jpeg', providerId: '300000000000001' }]);
  });

  it('status receipts, another phone number id and a non-WhatsApp object are ignored', () => {
    expect(parseWhatsAppWebhook(json('whatsapp-status.json'), '200000000000001')).toEqual([]);
    expect(parseWhatsAppWebhook(json('whatsapp-text.json'), '999')).toEqual([]);
    expect(parseWhatsAppWebhook({ object: 'page', entry: [] }, '200000000000001')).toEqual([]);
  });

  it('send: Graph messages endpoint with the token and the quoted context', async () => {
    mockPost.mockResolvedValue({ data: { messages: [{ id: 'wamid.OUT' }] } });
    expect(await whatsappSend({ to: '15551234567', phoneNumberId: '200000000000001', contextMessageId: 'wamid.TEST0001' }, 'At 3pm.')).toBe(true);
    expect(mockPost).toHaveBeenCalledWith(
      'https://graph.facebook.com/v21.0/200000000000001/messages',
      { messaging_product: 'whatsapp', recipient_type: 'individual', to: '15551234567', type: 'text', text: { preview_url: false, body: 'At 3pm.' }, context: { message_id: 'wamid.TEST0001' } },
      expect.objectContaining({ headers: { Authorization: 'Bearer test-whatsapp-token' } }),
    );
    mockPost.mockRejectedValueOnce(Object.assign(new Error('400'), { response: { data: { error: { message: 'Re-engagement message' } } } }));
    expect(await whatsappSend({ to: '1', phoneNumberId: '2' }, 'x')).toBe(false);
  });
});

describe('inbound email', () => {
  const opts = { allowedSenders: [] as string[], ownAddresses: ['digby@digby.example.test'], now: NOW };

  it('threads on the ROOT of References and replies threaded to the sender', () => {
    const r = parseInboundEmail(eml('gmail-alternative.eml'), opts);
    if (r.kind !== 'message') throw new Error('expected a message');
    expect(r.message.externalThreadId).toBe('<CAF0001-root@mail.example.com>');
    expect(r.message.externalUserId).toBe('ana@example.com');
    expect(r.message.providerMessageId).toBe('<CAF0002-reply@mail.example.com>');
    expect(r.message.text).toBe('Subject: Re: Trip to Málaga — hotels\n\nThanks! Can you also check flights from Lisbon on the 12th? Ideally under €200.\n\nAna');
    expect(r.message.replyTarget).toEqual({
      channel: 'email', to: 'ana@example.com', subject: 'Re: Trip to Málaga — hotels',
      inReplyTo: '<CAF0002-reply@mail.example.com>',
      references: ['<CAF0001-root@mail.example.com>', '<digby-reply-1@digby.example.test>', '<CAF0002-reply@mail.example.com>'],
    });
  });

  it('a first message threads on its own Message-ID; attachments ride as metadata (+ small text)', () => {
    const r = parseInboundEmail(eml('apple-mixed-attachments.eml'), opts);
    if (r.kind !== 'message') throw new Error('expected a message');
    expect(r.message.externalThreadId).toBe('<5A1B2C3D-0000-4000-8000-000000000001@example.net>');
    expect(r.message.replyTarget).toMatchObject({ subject: 'Re: Budget for December' });
    expect(r.message.attachments?.map((a) => a.filename)).toEqual(['résumé budget.csv', 'screenshot.png']);
  });

  it('"pair <code>" in the subject is the pairing command', () => {
    const raw = 'From: Ana <ana@example.com>\nSubject: pair ABCD-2345\nMessage-ID: <p1@example.com>\n\n(sent from my phone)';
    const r = parseInboundEmail(Buffer.from(raw), opts);
    if (r.kind !== 'message') throw new Error('expected a message');
    expect(r.message.text).toBe('pair ABCD2345');
  });

  it('auto-replies, bounces, lists and our own mail are dropped (no mail loops)', () => {
    const base = 'From: ana@example.com\nSubject: x\nMessage-ID: <a@b>\n';
    for (const extra of ['Auto-Submitted: auto-replied\n', 'Precedence: bulk\n', 'X-Autoreply: yes\n', 'List-Id: <list.example.com>\n', 'Return-Path: <>\n']) {
      expect(isAutomatedMail(parseEmail(`${base}${extra}\nbody`), [])).toBe(true);
    }
    expect(isAutomatedMail(parseEmail(`${base}Auto-Submitted: no\n\nbody`), [])).toBe(false);
    expect(isAutomatedMail(parseEmail('From: MAILER-DAEMON@example.com\n\nbounce'), [])).toBe(true);
    expect(parseInboundEmail(Buffer.from('From: digby@digby.example.test\nSubject: loop\n\nhi'), opts).kind).toBe('ignore');
  });

  it('the optional sender allowlist: exact address or @domain', () => {
    expect(senderAllowed('ana@example.com', [])).toBe(true);
    expect(senderAllowed('ana@example.com', ['@example.com'])).toBe(true);
    expect(senderAllowed('ana@example.com', ['bob@example.com'])).toBe(false);
    expect(senderAllowed('ana@evil-example.com', ['@example.com'])).toBe(false);
    expect(parseInboundEmail(eml('gmail-alternative.eml'), { ...opts, allowedSenders: ['@example.org'] }).kind).toBe('ignore');
  });

  it('reply goes through the existing Digby SMTP sender with the threading headers', async () => {
    await emailReply({ to: 'ana@example.com', subject: 'Re: x', inReplyTo: '<m@x>', references: ['<r@x>', '<m@x>'] }, 'answer', 'chat-1');
    expect(mockSendDigbyEmail).toHaveBeenCalledWith(
      { to: 'ana@example.com', subject: 'Re: x', text: 'answer', inReplyTo: '<m@x>', references: ['<r@x>', '<m@x>'] },
      { sessionId: 'chat-1' },
    );
  });
});

describe('iMessage (agent link)', () => {
  const agent = { id: 'agent-1', userId: 'owner-1' };

  it('normalises handles, keys dedupe per owner, groups never get a reply target', () => {
    const msgs = parseAgentInbound({
      messages: [
        { guid: 'G-1', handle: '+1 (555) 123-4567', text: 'running late', displayName: 'Mom', date: '2026-11-19T17:00:00.000Z' },
        { guid: 'G-2', handle: 'Friend@Example.com', text: 'dinner?', isGroup: true, chatGuid: 'iMessage;+;chat123' },
        { guid: '', handle: '+15551234567', text: 'no guid' },
        { guid: 'G-3', handle: 'not a handle', text: 'junk' },
      ],
    }, agent, NOW);
    expect(msgs).toHaveLength(2);
    expect(msgs[0]).toMatchObject({
      channel: 'imessage', providerMessageId: 'owner-1:G-1', externalUserId: '+15551234567', externalThreadId: '+15551234567',
      ownerUserId: 'owner-1', senderLabel: 'Mom (+15551234567)', isGroup: false,
      replyTarget: { channel: 'imessage', to: '+15551234567', agentId: 'agent-1' },
    });
    expect(msgs[1]).toMatchObject({ externalUserId: 'friend@example.com', externalThreadId: 'group:iMessage;+;chat123', isGroup: true, replyTarget: { to: '' } });
  });

  it('caps a batch and tolerates junk', () => {
    expect(parseAgentInbound(null, agent)).toEqual([]);
    const many = Array.from({ length: 80 }, (_, i) => ({ guid: `g${i}`, handle: '+15551234567', text: 'x' }));
    expect(parseAgentInbound({ messages: many }, agent)).toHaveLength(50);
  });
});
