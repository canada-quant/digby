/**
 * Self-hosted inbound gateway orchestrator:
 *  - `runInboundSignalPollCronOnce`: durable 30s worker cron polling
 *    `signal-cli-rest-api` (`GET /v1/receive/{number}`) for zero-ingress Signal
 *    setups (no-op `'off'` when `SIGNAL_API_URL`/`SIGNAL_NUMBER` are unset or
 *    when push-webhook mode `SIGNAL_WEBHOOK_SECRET` is configured).
 *  - `startSelfhostInboundGateways`: starts persistent self-hosted WebSocket /
 *    long-poll listeners (`DiscordGatewayClient` when `DISCORD_GATEWAY_BOT_TOKEN`
 *    is set; `MatrixSyncClient` when Matrix env vars are set without
 *    `MATRIX_WEBHOOK_SECRET`). Completely inert when unconfigured.
 */

import logger from '../../../utils/logger';
import { DiscordGatewayClient, discordGatewayConfig } from './channels/discord-gateway';
import { MatrixSyncClient, matrixInboundConfig } from './channels/matrix';
import { pollSignalMessages, signalInboundConfig, signalSendMessage } from './channels/signal';

export async function runInboundSignalPollCronOnce(
  env: NodeJS.ProcessEnv = process.env,
  deps?: { fetch?: typeof fetch },
): Promise<string> {
  const cfg = signalInboundConfig(env);
  if (cfg.missing.length || cfg.webhookSecret) return 'off';
  try {
    const messages = await pollSignalMessages({ env, fetch: deps?.fetch });
    if (!messages.length) return 'idle';
    const { processInbound } = await import('./inbound-pipeline');
    let processed = 0;
    for (const msg of messages) {
      const res = await processInbound(msg);
      processed++;
      if (res.notice && msg.replyTarget.channel === 'signal') {
        await signalSendMessage(msg.replyTarget, res.notice, { env, fetch: deps?.fetch });
      }
    }
    return `ok processed=${processed}`;
  } catch (err: any) {
    const msg = String(err?.message ?? err).slice(0, 160);
    logger.warn(`inbound-signal-poll failed: ${msg}`);
    return `err: ${msg}`.slice(0, 200);
  }
}

export interface SelfhostGatewaysHandle {
  active: string[];
  stop: () => void;
}

export function startSelfhostInboundGateways(opts: {
  env?: NodeJS.ProcessEnv;
  WebSocketCtor?: typeof WebSocket;
  fetch?: typeof fetch;
} = {}): SelfhostGatewaysHandle {
  const env = opts.env ?? process.env;
  const active: string[] = [];
  const stoppers: Array<() => void> = [];

  const handleInbound = async (msg: import('./inbound.types').InboundMessage) => {
    const { processInbound } = await import('./inbound-pipeline');
    return processInbound(msg);
  };

  const discordCfg = discordGatewayConfig(env);
  if (!discordCfg.missing.length) {
    const client = new DiscordGatewayClient({
      onMessage: handleInbound,
      env,
      WebSocketCtor: opts.WebSocketCtor,
    });
    if (client.start()) {
      active.push('discord-gateway');
      stoppers.push(() => client.stop());
      logger.info('inbound: started self-hosted Discord Gateway WebSocket listener');
    }
  }

  const matrixCfg = matrixInboundConfig(env);
  if (!matrixCfg.missing.length && !matrixCfg.webhookSecret) {
    const client = new MatrixSyncClient({
      onMessage: handleInbound,
      env,
      fetch: opts.fetch,
    });
    if (client.start()) {
      active.push('matrix-sync');
      stoppers.push(() => client.stop());
      logger.info('inbound: started self-hosted Matrix /sync long-poll listener');
    }
  }

  return {
    active,
    stop: () => {
      for (const s of stoppers) {
        try { s(); } catch { /* best-effort */ }
      }
    },
  };
}
