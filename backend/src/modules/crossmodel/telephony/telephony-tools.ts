/**
 * SUP-7 telephony — the two tools a run may call: send_sms and
 * place_phone_call. They ride the run's extra-tool seam (like the SUP-3
 * hand-off tool) and are offered only when:
 *
 *   - telephony is on (a provider, not air-gapped);
 *   - the run's owner is an adult with a line to send from (the agent's own
 *     number in an agent chat, else the person's own Digby number);
 *   - the chat is NOT a phone requester thread or a Slack / Teams channel
 *     thread (those run with a narrowed tool set and must never place a call).
 *
 * Every call goes through outbound.ts (hard checks, then SUP-1 with the
 * built-in 'ask').
 */

import { runOutboundTool, type ToolRunContext } from './outbound';
import { telephonyEnabled } from './telephony-config';
import { TELEPHONY_LIMITS } from './telephony-limits';
import { lineForRun, requesterThreadForChat } from './telephony.service';

export const SEND_SMS_SCHEMA = {
  type: 'function',
  function: {
    name: 'send_sms',
    description:
      'Send ONE text message from the user\'s Digby number to ONE phone number. Nothing is sent until the user approves the card '
      + '(their approval rules decide; a first text to a new number always asks). Never for emergency, short or premium numbers. '
      + 'One recipient per call — never a list. Re-call with only confirmationId after the user confirms in a new message.',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'One phone number, international form: +15145550123.' },
        text: { type: 'string', description: `The text, at most ${TELEPHONY_LIMITS.smsSendMaxChars} characters. Plain words, no markdown.` },
        confirmationId: { type: 'string', description: 'Only when re-calling after the user confirmed the staged card.' },
      },
      required: ['to', 'text'],
    },
  },
} as const;

export const PLACE_CALL_SCHEMA = {
  type: 'function',
  function: {
    name: 'place_phone_call',
    description:
      'Phone ONE number from the user\'s Digby number and deliver a short message by voice. Digby first says it is an AI assistant and that the call is '
      + 'transcribed, then speaks the message and can take a short reply; the transcript lands in this conversation. Nothing is dialled until the user approves '
      + 'the card. Calls only go out 9:00–21:30 on weekdays and 10:00–18:00 on weekends in the recipient\'s time. Never emergency, N11, short or premium numbers.',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'One phone number, international form: +15145550123.' },
        message: { type: 'string', description: `What to say once they answer, at most ${TELEPHONY_LIMITS.callMessageMaxChars} characters.` },
        confirmationId: { type: 'string', description: 'Only when re-calling after the user confirmed the staged card.' },
      },
      required: ['to', 'message'],
    },
  },
} as const;

/** May this run be offered the phone tools? Fail-closed (false) on any error. */
export async function phoneToolsOffered(input: { userId: string; chatId: string; agentId: string | null; channelThread?: boolean }): Promise<boolean> {
  if (!telephonyEnabled() || input.channelThread) return false;
  try {
    if (await requesterThreadForChat(input.chatId)) return false;
    return !!(await lineForRun(input.userId, input.agentId));
  } catch {
    return false;
  }
}

export function makePhoneTools(run: ToolRunContext): Array<{ schema: any; execute: (args: any) => Promise<string> }> {
  return [
    { schema: SEND_SMS_SCHEMA, execute: (args: any) => runOutboundTool('sms', args, run) },
    { schema: PLACE_CALL_SCHEMA, execute: (args: any) => runOutboundTool('call', args, run) },
  ];
}
