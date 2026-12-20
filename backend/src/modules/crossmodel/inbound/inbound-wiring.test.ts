/**
 * AGT-2 — source pins on the wiring that cannot run in a hermetic unit test:
 * the chat-agent finalize calls the inbound reply hook (and only for webhook-
 * origin runs carrying the frame's ref), the open router mounts /inbound, the
 * iMessage agent routes sit behind agent-token auth, and the webhook paths the
 * limiter matches are exactly the routes the router serves.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { INBOUND_WEBHOOK_PATH_RE } from './webhook-paths';
import { rawBodyParserFor } from './raw-body';

const src = (rel: string) => readFileSync(join(__dirname, '..', rel), 'utf8');

describe('AGT-2 wiring', () => {
  it('the chat-agent finalize hands inbound runs to the reply path, beside the run_completed hook, never on a cancelled machine wake', () => {
    const s = src('../digby/chat-agent/chat-agent.service.ts');
    const hook = s.indexOf("import('../../crossmodel/inbound/inbound-reply')");
    expect(hook).toBeGreaterThan(-1);
    const block = s.lastIndexOf('if (chatId && !cancelledMachineWake) {', hook);
    expect(block).toBeGreaterThan(-1);
    expect(hook - block).toBeLessThan(4000); // inside that block
    expect(s.slice(hook - 200, hook)).toContain("args.messageOrigin === 'webhook' && message.startsWith('[INBOUND ref=')");
    expect(s.slice(hook, hook + 200)).toContain('deliverInboundReplyForRun({ chatId, userId, message, finalText })');
  });

  it('the open router mounts the inbound router; the agent routes ride authenticateAgent', () => {
    expect(src('crossmodel-open.routes.ts')).toContain("router.use('/inbound', inboundRouter);");
    const im = src('imessage/imessage.routes.ts');
    expect(im).toContain("router.get('/agent/inbound-config', authenticateAgent,");
    expect(im).toContain("router.post('/agent/inbound', authenticateAgent,");
  });

  it('the limiter matcher and the raw-body parser cover exactly the four signed webhook POSTs (case / trailing slash tolerant)', () => {
    for (const p of ['/inbound/slack/events', '/inbound/discord/interactions', '/inbound/whatsapp/webhook', '/inbound/email', '/INBOUND/Email/', '/inbound/slack/events/']) {
      expect(INBOUND_WEBHOOK_PATH_RE.test(p)).toBe(true);
    }
    for (const p of ['/inbound/channels', '/inbound/slack/pairing-code', '/inbound/email/x', '/webhooks/c/fire']) {
      expect(INBOUND_WEBHOOK_PATH_RE.test(p)).toBe(false);
    }
    expect(rawBodyParserFor('POST', '/slack/events')).toBe('small');
    expect(rawBodyParserFor('POST', '/Discord/Interactions/')).toBe('small');
    expect(rawBodyParserFor('POST', '/whatsapp/webhook')).toBe('whatsapp');
    expect(rawBodyParserFor('POST', '/email')).toBe('email');
    expect(rawBodyParserFor('GET', '/whatsapp/webhook')).toBeNull();
    expect(rawBodyParserFor('POST', '/channels')).toBeNull();
    expect(rawBodyParserFor('PATCH', '/slack')).toBeNull();
  });

  it('SUP-3: the Slack interactivity and Teams activity endpoints are limited and read raw, bounded bodies', () => {
    for (const p of ['/inbound/slack/interactivity', '/inbound/teams/messages', '/INBOUND/Teams/Messages/']) expect(INBOUND_WEBHOOK_PATH_RE.test(p)).toBe(true);
    for (const p of ['/inbound/teams', '/inbound/slack/interactivity/x']) expect(INBOUND_WEBHOOK_PATH_RE.test(p)).toBe(false);
    expect(rawBodyParserFor('POST', '/slack/interactivity')).toBe('small');
    expect(rawBodyParserFor('POST', '/teams/messages')).toBe('small');
    expect(rawBodyParserFor('GET', '/teams/messages')).toBeNull();
  });

  it('the router serves those paths and nothing else without a session', () => {
    const r = src('inbound/inbound.routes.ts');
    for (const line of r.split('\n').filter((l) => /^router\.(get|post|patch|delete)\(/.test(l))) {
      // SUP-3 adds the Slack offer buttons (signed like events) and the Teams activity endpoint (Bot Framework JWT).
      const open = /\/slack\/events'|\/slack\/interactivity'|\/discord\/interactions'|\/whatsapp\/webhook'|'\/email'|\/teams\/messages'/.test(line);
      expect({ line, authenticated: line.includes('authenticate, rejectChild') }).toEqual({ line, authenticated: !open });
    }
  });
});
