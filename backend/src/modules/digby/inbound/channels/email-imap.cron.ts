/**
 * Durable worker cron handler for built-in IMAP inbound email polling
 * (registered in worker.ts as `inbound-email-imap`, every 60s, non-volume-bound).
 *
 * Never throws; returns a <= 200-char status line for cron_jobs.lastStatus.
 */

import logger from '../../../../utils/logger';
import { emailInboundConfig, emailReply, parseInboundEmail } from './email';
import { pollImapMailbox, type ImapWatermark, type ImapWatermarkStore } from './email-imap';

const WATERMARK_TTL_SEC = 90 * 24 * 60 * 60;

async function redisWatermarkStore(): Promise<ImapWatermarkStore> {
  const { default: redisClient } = await import('../../../../config/redis');
  return {
    async get(key: string): Promise<ImapWatermark | null> {
      const raw = await redisClient.get(key);
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed?.uidValidity === 'number' && typeof parsed?.lastUid === 'number') {
          return { uidValidity: parsed.uidValidity, lastUid: parsed.lastUid };
        }
      } catch { /* ignore corrupt watermark */ }
      return null;
    },
    async set(key: string, val: ImapWatermark): Promise<void> {
      await redisClient.set(key, JSON.stringify(val), { EX: WATERMARK_TTL_SEC });
    },
  };
}

export async function runInboundEmailImapCronOnce(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const cfg = emailInboundConfig(env);
  if (!cfg.imap) return 'off';

  try {
    const [{ processInbound }, store] = await Promise.all([
      import('../inbound-pipeline'),
      redisWatermarkStore(),
    ]);
    const own = [env.DIGBY_SMTP_FROM, env.DIGBY_SMTP_USER, cfg.imap.user]
      .map((s) => String(s ?? '').trim())
      .filter(Boolean);

    const r = await pollImapMailbox({
      config: cfg.imap,
      store,
      async onRawMessage(raw) {
        const parsed = parseInboundEmail(raw, {
          allowedSenders: cfg.allowedSenders,
          ownAddresses: own,
          requireAuthResults: true,
          trustedAuthServers: cfg.trustedAuthServers,
        });
        if (parsed.kind === 'ignore') return 'ignored';
        const res = await processInbound(parsed.message);
        if ((res.outcome.status === 'paired' || res.outcome.status === 'steered') && res.notice && parsed.message.replyTarget.channel === 'email' && cfg.replyConfigured) {
          await emailReply(parsed.message.replyTarget, res.notice);
        }
        return 'processed';
      },
    });

    const summary = r.status === 'init'
      ? `init uid=${r.lastUid}`
      : r.status === 'idle'
        ? `idle uid=${r.lastUid}`
        : `ok checked=${r.checked} processed=${r.processed} ignored=${r.ignored}${r.oversized ? ` oversized=${r.oversized}` : ''}${r.stoppedOnError ? ` stop=${r.stoppedOnError}` : ''}`;
    if (r.processed > 0 || r.status === 'init' || r.stoppedOnError) {
      logger.info(`inbound-email-imap: ${summary}`);
    }
    return summary.slice(0, 200);
  } catch (err: any) {
    const msg = String(err?.message ?? err).slice(0, 160);
    logger.warn(`inbound-email-imap failed: ${msg}`);
    return `err: ${msg}`.slice(0, 200);
  }
}
