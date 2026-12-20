/**
 * SUP-7 — the seams telephony rides in shared files (source pins, the
 * channel-wiring idiom). Each line is what keeps a guarantee:
 *
 *  - chat-agent: an agent's phone requester chat is narrowed (applyPhoneSafety,
 *    right after the meeting-safe set); a person's own line gets the same
 *    posture (phoneRequesterContext); the phone tools are offered only through
 *    phoneToolsOffered and never on a shared-chat participant's turn; the
 *    answer to a [PHONE ref=…] run goes back by text (webhook origin only);
 *  - the inbox Confirm of a telephony card executes through the telephony gate
 *    (which re-runs every hard check), not the generic platform executor;
 *  - the media WebSocket is attached to the HTTP server; the worker runs the
 *    telephony cron;
 *  - no *_DISABLED kill switch was added (the provider name is the switch),
 *    so platform/switch-registry.ts needs no entry.
 */

import { readFileSync } from 'fs';
import { join } from 'path';

const src = (rel: string) => readFileSync(join(__dirname, '..', rel), 'utf8');
const root = (rel: string) => readFileSync(join(__dirname, '..', '..', '..', rel), 'utf8');

describe('SUP-7 wiring', () => {
  it('chat-agent: phone-safe narrowing, the own-line context, the tools, the reply hook', () => {
    const s = src('../digby/chat-agent/chat-agent.service.ts');
    const meeting = s.indexOf("s.applyMeetingSafety(a, chatId)");
    const phone = s.indexOf("s.applyPhoneSafety(a, chatId, message)");
    expect(meeting).toBeGreaterThan(-1);
    expect(phone).toBeGreaterThan(meeting);
    expect(s).toContain('const runAssistant = chatAssistant ?? runNamedAgent ?? phoneLineRequester;');
    expect(s).toContain("m.phoneToolsOffered({ userId, chatId, agentId: runNamedAgent?.id ?? null })");
    expect(s).toContain('phoneToolkit && chatId && userId && !sharedParticipantTurn');
    expect(s).toContain("if (args.messageOrigin === 'webhook' && message.startsWith('[PHONE ref=')) {");
    expect(s).toContain('m.deliverPhoneReplyForRun({ chatId, userId, message, finalText })');
  });

  it('the inbox Confirm of a telephony card goes through the telephony gate', () => {
    const s = src('confirmations.controller.ts');
    const branch = s.indexOf("row.tool === 'send_sms' || row.tool === 'place_phone_call' || row.tool === 'sms_reply'");
    expect(branch).toBeGreaterThan(-1);
    expect(branch).toBeLessThan(s.indexOf('executeConfirmedPlatformTool('));
    expect(s).toContain('executeConfirmedTelephonyTool(userId, row.tool, row.args, row.chatId, id)');
  });

  it('the media WebSocket is attached; the worker runs the telephony cron', () => {
    expect(root('server.ts')).toContain('m.attachTelephonyMediaServer(httpServer)');
    const w = root('worker.ts');
    expect(w).toContain("{ id: 'telephony', intervalSec: 300 }");
    expect(w).toContain('runTelephonyCronOnce()');
  });

  it('no telephony kill-switch env was introduced (the provider name is the switch)', () => {
    const cfg = src('telephony/telephony-config.ts');
    expect(cfg).not.toMatch(/TELEPHONY_[A-Z_]*DISABLED/);
    expect(src('../digby/platform/switch-registry.ts')).not.toContain('TELEPHONY');
  });
});
