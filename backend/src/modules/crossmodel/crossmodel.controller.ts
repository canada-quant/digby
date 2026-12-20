import { Request, Response } from 'express';
// isAdminViewer = ONE admin predicate: ADMIN role, or the owner e-mail on PRODUCTION only — the inline
// `email !== 'example-user@example.com'` checks made that address a super-admin on any open-registration
// self-host (self-host setup hardening 2026-10-20).
import { isAdminViewer } from './view/view-mode';
import logger from '../../utils/logger';
import prisma from '../../config/database';
// SEC-10 (2026-11-20): the route handlers were split by area into handler-group classes in the sibling
// crossmodel-controller.<area>.ts files (pure moves; see the mixin call after the class). This file stays the public
// entry: the default export is still `new CrossModelController()` and the helpers it exported are re-exported here.
export { getClientIp, quotaClientIp } from './crossmodel-controller.shared';
import { CrossModelChatHandlers } from './crossmodel-controller.chat';
import { CrossModelChatRunHandlers } from './crossmodel-controller.chat-run';
import { CrossModelStreamQueryHandlers } from './crossmodel-controller.stream-query';
import { CrossModelMediaHandlers } from './crossmodel-controller.media';
import { CrossModelFeedbackHandlers } from './crossmodel-controller.feedback';
import { CrossModelAdminSettingsHandlers } from './crossmodel-controller.admin-settings';
import { recordSecurityAuditEvent, CrossModelAdminUsersHandlers } from './crossmodel-controller.admin-users';
import { CrossModelAdminMetricsHandlers } from './crossmodel-controller.admin-metrics';
import { CrossModelHomeHandlers } from './crossmodel-controller.home';
import { mixinHandlerGroups } from './crossmodel-controller.mixin';
import {
  invalidateLimitCache,
  getPatienceAutoOnlyState,
  setPatienceAutoOnly,
  PATIENCE_AUTO_ONLY_KEY,
  // Audit 2026-09-26: the Always-Auto switch flips through the audited shape
  // (strict value, idempotent, `_by` row, `patience_switch` telemetry) + a GET
  // with since / by. (The signed-in Advanced preset is honoured only under the
  // PATIENCE_AUTO_ONLY_HONOUR_PRESET opt-in — platform/send-mode.ts.)
  parsePatienceSwitchValue,
} from './rate-limit.service';
// Supervisor OFF switch (owner 2026-09-26): the two admin-only SystemSettings
// ride the generic PUT /admin/settings/:key with validation + audit + telemetry.
import { getSupervisorSwitchState, isSupervisorSwitchKey, parseSwitchValue, setSupervisorSwitch } from '../digby/platform/supervisor-switch';

// The interface of the same name below types the handler groups that mixinHandlerGroups copies onto this
// prototype at module load (it throws on a duplicate method), so the declaration merge is intentional.
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class CrossModelController {

  /**
   * PUT /api/crossmodel/admin/settings/:key
   * Updates a single SystemSetting value (admin only).
   * Body: { value: string }
   */
  async updateAdminSetting(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }

    try {
      const { key } = req.params;
      const { value } = req.body as { value: string };

      if (value === undefined || value === null) {
        return res.status(400).json({ error: 'value is required' });
      }

      // Supervisor OFF switch (owner 2026-09-26): `fleet_supervisor_enabled` /
      // `project_supervisors_enabled` accept ONLY 1|0|true|false|on|off, are
      // idempotent (an unchanged value writes nothing, so `since` stays the
      // real flip time), stamp the `<key>_by` audit row with the admin's
      // identity, invalidate the 60 s cache, reset the skipped-wake counter and
      // write the {action:'flipped'} telemetry row — all inside
      // setSupervisorSwitch. The response carries the fresh state.
      if (isSupervisorSwitchKey(key)) {
        const parsed = parseSwitchValue(value);
        if (parsed === null) {
          return res.status(400).json({ error: `value must be one of 1|0|true|false|on|off for ${key}` });
        }
        const flip = await setSupervisorSwitch(key, parsed, String(user?.email || user?.id || 'admin'));
        if (flip.changed) logger.info(`Admin updated setting: ${key}=${parsed ? '1' : '0'} (by ${user?.email ?? user?.id})`);
        const state = await getSupervisorSwitchState();
        return res.json({ success: true, data: flip.setting ?? { key, value: parsed ? '1' : '0' }, changed: flip.changed, state });
      }

      // Always-Auto switch (patience plan; audited since the 2026-09-26 audit):
      // the same contract as the supervisor switches — 1|0|true|false|on|off
      // only, idempotent (an unchanged value writes nothing, so `since` stays
      // the real flip time), `patience_auto_only_by` stamped with the admin's
      // identity, the 60 s cache invalidated; the response carries the state.
      if (key === PATIENCE_AUTO_ONLY_KEY) {
        const parsed = parsePatienceSwitchValue(value);
        if (parsed === null) {
          return res.status(400).json({ error: `value must be one of 1|0|true|false|on|off for ${key}` });
        }
        const flip = await setPatienceAutoOnly(parsed, String(user?.email || user?.id || 'admin'));
        if (flip.changed) logger.info(`Admin updated setting: ${key}=${parsed ? '1' : '0'} (by ${user?.email ?? user?.id})`);
        const state = await getPatienceAutoOnlyState();
        return res.json({ success: true, data: flip.setting ?? { key, value: parsed ? '1' : '0' }, changed: flip.changed, state });
      }

      const setting = await prisma.systemSetting.upsert({
        where: { key },
        update: { value: String(value) },
        create: { key, value: String(value) },
      });

      // Invalidate in-memory cache for rate limit settings
      if (key === 'deep_research_daily_limit') {
        invalidateLimitCache();
      }
      // Rollout self-governance (2026-09-27): the automaton's switch read through
      // the generic path drops its 60 s cache too (PUT /admin/model-roles/decision-rollout is the audited path).
      if (key === 'decision_gate_auto_rollout') {
        try { (await import('../digby/platform/decision-gate-rollout')).invalidateRolloutSettingCache(); } catch { /* fail-open */ }
      }

      // The generic path names the admin too (audit 2026-09-26: the 20:35Z
      // flip's log line carried no identity, and the container is gone).
      logger.info(`Admin updated setting: ${key}=${value} (by ${user?.email ?? user?.id ?? 'admin'})`);
      return res.json({ success: true, data: setting });
    } catch (error: any) {
      logger.error('updateAdminSetting error:', error.message);
      return res.status(500).json({ error: 'Failed to update setting' });
    }
  }

  /**
   * Append one security-control event to the acting admin's tenant ledger.
   *
   * Never throws and never blocks the response: the status/password change has
   * already committed by the time this runs, and failing the request because an
   * audit insert hiccuped would trade a missing record for a broken product
   * (the same posture recordAuditEvent itself documents).
   */
  private async recordSecurityAudit(input: {
    actorId: string;
    action: 'account.deactivated' | 'account.reactivated' | 'account.password_reset';
    targetUserId: string;
    detail: Record<string, unknown>;
    req: Request;
  }): Promise<void> {
    await recordSecurityAuditEvent(input);
  }

}

// SEC-10: the handler groups (crossmodel-controller.<area>.ts) are mixed onto this class's prototype, so
// CrossModelController stays one flat controller with every route handler an own prototype method.
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging -- see the class above: mixinHandlerGroups provides these
export interface CrossModelController extends
  CrossModelChatHandlers, CrossModelChatRunHandlers, CrossModelStreamQueryHandlers, CrossModelMediaHandlers,
  CrossModelFeedbackHandlers, CrossModelAdminSettingsHandlers, CrossModelAdminUsersHandlers, CrossModelAdminMetricsHandlers,
  CrossModelHomeHandlers {}
mixinHandlerGroups(CrossModelController, [
  CrossModelChatHandlers, CrossModelChatRunHandlers, CrossModelStreamQueryHandlers, CrossModelMediaHandlers,
  CrossModelFeedbackHandlers, CrossModelAdminSettingsHandlers, CrossModelAdminUsersHandlers, CrossModelAdminMetricsHandlers,
  CrossModelHomeHandlers,
]);

export default new CrossModelController();

