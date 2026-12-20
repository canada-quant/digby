/**
 * F1 chat capabilities — what THIS instance offers, from the one setup table
 * (platform/instance-setup.ts computeInstanceSetup) plus the two runtime
 * levers that sit outside it (meetings' own availability and the
 * NAMED_AGENTS_DISABLED ops lever). Env reads only; no I/O.
 *
 * A Settings section shows only what is available here: no Slack row when the
 * Slack bot is not set up. An ADMIN gets `hint` — the setup table's own "how"
 * (env names, provider console) — so the row can say "not set up — how"; a
 * non-admin never receives it.
 */

import { computeInstanceSetup } from '../../digby/platform/instance-setup';
import { meetingsAvailability } from '../meetings/meeting-limits';
import { namedAgentsDisabled } from '../named-agents/named-agent-limits';

export interface InstanceOffer {
  configured: boolean;
  /** Admins only: how to set it up (the setup table's hint). */
  hint?: string;
}

export interface InstanceAvailability {
  slack: InstanceOffer;
  teams: InstanceOffer;
  meetings: InstanceOffer;
  email: InstanceOffer;
  whatsapp: InstanceOffer;
  imessage: InstanceOffer;
  /** Mail / calendar / documents can be read from Google or Microsoft 365 on this instance. */
  google: InstanceOffer;
  microsoft: InstanceOffer;
  /** The ops lever: nothing new may start for a chat's protected identity. */
  identitiesSwitchedOff: boolean;
}

/** Where an admin sets the instance up (Account → Admin → Setup). */
export const ADMIN_SETUP_HREF = '/account?tab=admin';
/** Where a user connects their own accounts and pairs channels. */
export const INTEGRATIONS_HREF = '/account?tab=integrations';

export function instanceAvailability(env: NodeJS.ProcessEnv = process.env, opts: { admin?: boolean } = {}): InstanceAvailability {
  const setup = computeInstanceSetup(env);
  const hasAll = (keys: string[]) => keys.every((k) => Boolean(String(env[k] ?? '').trim()));
  const offer = (key: string, fallbackEnv?: string[], fallbackHint?: string): InstanceOffer => {
    const f = setup.features.find((x) => x.key === key);
    if (f) {
      const configured = f.configured === true;
      return { configured, ...(opts.admin && !configured && f.hint ? { hint: f.hint } : {}) };
    }
    if (fallbackEnv) {
      const configured = hasAll(fallbackEnv);
      return { configured, ...(opts.admin && !configured && fallbackHint ? { hint: fallbackHint } : {}) };
    }
    return { configured: false };
  };
  const meetings = meetingsAvailability(env);
  return {
    slack: offer('inbound_slack', ['SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET'], 'Set SLACK_BOT_TOKEN and SLACK_SIGNING_SECRET (docs/INBOUND_CHANNELS.md).'),
    teams: offer('agents_teams', ['TEAMS_BOT_APP_ID', 'TEAMS_BOT_APP_SECRET'], 'Set TEAMS_BOT_APP_ID and TEAMS_BOT_APP_SECRET (docs/TEAMS_BOT.md).'),
    meetings: { configured: meetings.available, ...(opts.admin && !meetings.available && meetings.reason ? { hint: meetings.reason } : {}) },
    email: offer('inbound_email', ['INBOUND_EMAIL_SECRET', 'DIGBY_SMTP_USER', 'DIGBY_SMTP_PASS'], 'Set INBOUND_EMAIL_SECRET, DIGBY_SMTP_USER and DIGBY_SMTP_PASS (docs/INBOUND_CHANNELS.md).'),
    whatsapp: offer('inbound_whatsapp', ['WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_APP_SECRET'], 'Set WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ACCESS_TOKEN and WHATSAPP_APP_SECRET (docs/INBOUND_CHANNELS.md).'),
    // iMessage rides the owner's paired Mac (no instance env); the Mac pairs against the public URL.
    imessage: offer('mac_agent'),
    google: offer('google'),
    microsoft: offer('microsoft'),
    identitiesSwitchedOff: namedAgentsDisabled(env),
  };
}
