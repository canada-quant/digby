/**
 * Is an inbound channel configured on THIS instance — the ONE definition the
 * Account → Integrations cards (inbound.controller listChannels) and the
 * account overview (get_account_overview / GET /platform/account,
 * self-operation lane F2, 2026-11-22) both read. Env NAMES only, never values.
 *
 * A light module on purpose: inbound.controller pulls the whole inbound
 * pipeline, which an overview read must never load.
 */

import { discordInboundConfig } from './channels/discord';
import { discordGatewayConfig } from './channels/discord-gateway';
import { emailInboundConfig } from './channels/email';
import { homeassistantInboundConfig } from './channels/homeassistant';
import { matrixInboundConfig } from './channels/matrix';
import { signalInboundConfig } from './channels/signal';
import { slackInboundConfig } from './channels/slack';
import { whatsappInboundConfig } from './channels/whatsapp';
import type { InboundChannel } from './inbound.types';

export function channelConfigured(channel: InboundChannel): { configured: boolean; missing: string[] } {
  switch (channel) {
    case 'slack': { const c = slackInboundConfig(); return { configured: !c.missing.length, missing: c.missing }; }
    case 'discord': {
      const c = discordInboundConfig();
      const gw = discordGatewayConfig();
      if (!c.missing.length || !gw.missing.length) return { configured: true, missing: [] };
      return { configured: false, missing: c.missing };
    }
    case 'whatsapp': { const c = whatsappInboundConfig(); return { configured: !c.missing.length, missing: c.missing }; }
    case 'email': {
      const c = emailInboundConfig();
      const missing = [...c.missing, ...(c.replyConfigured ? [] : ['DIGBY_SMTP_USER', 'DIGBY_SMTP_PASS'])];
      return { configured: !missing.length, missing };
    }
    case 'imessage': return { configured: true, missing: [] };
    case 'signal': { const c = signalInboundConfig(); return { configured: !c.missing.length, missing: c.missing }; }
    case 'matrix': { const c = matrixInboundConfig(); return { configured: !c.missing.length, missing: c.missing }; }
    case 'homeassistant': { const c = homeassistantInboundConfig(); return { configured: !c.missing.length, missing: c.missing }; }
  }
}
