/**
 * Register the env-defined self-hosted endpoints at boot (Gap-Closure Roadmap
 * SEC-2). See sovereign-plan.ts for the env contract.
 *
 * Idempotent and conservative, so an admin's edits in the UI survive restarts:
 *   - a missing `sovereign*` endpoint is CREATED from the env;
 *   - an existing one gets the env's base URL and key, and any model id the
 *     env names that it does not list yet is APPENDED (an endpoint the admin
 *     disabled stays disabled);
 *   - existing model entries (and every flag an admin toggled on them) are
 *     never rewritten or removed.
 * Runs only when MODEL_PROFILE=sovereign. A failure is logged, never fatal: the
 * seats then show "does not resolve" in the admin panel, and with the vendor
 * keys stripped nothing falls back to a hosted API.
 */
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { isSovereignProfile } from '../../../config/model-profile';
import { buildSovereignPlan, type SovereignPlan } from './sovereign-plan';
import {
  createEndpoint,
  updateEndpoint,
  normalizeBaseUrl,
  type EndpointModelEntry,
} from './model-endpoints.service';
import { clearModelRoleCache } from './model-roles.service';

export interface SovereignSeedResult {
  skipped?: 'not_sovereign' | 'not_configured';
  created: string[];
  updated: string[];
  unchanged: string[];
  failed: Array<{ label: string; error: string }>;
}

export async function ensureSovereignEndpoints(
  plan: SovereignPlan = buildSovereignPlan(process.env),
): Promise<SovereignSeedResult> {
  const result: SovereignSeedResult = { created: [], updated: [], unchanged: [], failed: [] };
  if (!isSovereignProfile()) return { ...result, skipped: 'not_sovereign' };
  if (plan.endpoints.length === 0) {
    logger.warn(
      'model-profile: MODEL_PROFILE=sovereign but SOVEREIGN_BASE_URL / SOVEREIGN_CHAT_MODEL are not set — ' +
        'no self-hosted endpoint was registered. Assign seats in Account → Admin → Model endpoints.',
    );
    return { ...result, skipped: 'not_configured' };
  }

  for (const ep of plan.endpoints) {
    try {
      const existing = await prisma.modelEndpoint.findFirst({ where: { label: ep.label, ownerUserId: null } });
      if (!existing) {
        await createEndpoint({
          label: ep.label,
          providerShape: 'openai_chat',
          baseUrl: ep.baseUrl,
          apiKey: ep.apiKey || undefined,
          models: ep.models,
          enabled: true,
        });
        result.created.push(ep.label);
        continue;
      }
      const have: EndpointModelEntry[] = Array.isArray(existing.models) ? (existing.models as any) : [];
      const haveIds = new Set(have.map(m => m?.id));
      const added = ep.models.filter(m => !haveIds.has(m.id));
      const patch: Record<string, unknown> = {};
      if (normalizeBaseUrl(ep.baseUrl) !== existing.baseUrl) patch.baseUrl = ep.baseUrl;
      if (added.length) patch.models = [...have, ...added];
      // The env is authoritative for the key only when it names one; an
      // admin-entered key on an env-keyless endpoint is left alone.
      if (ep.apiKey) patch.apiKey = ep.apiKey;
      // An endpoint an admin DISABLED stays disabled (review 2026-11-19): the
      // seats then show "does not resolve" until the admin re-enables it.
      if (!existing.enabled) {
        logger.warn(`model-profile: the self-hosted endpoint "${ep.label}" is disabled in the admin panel — leaving it disabled`);
      }
      const meaningful = Object.keys(patch).filter(k => k !== 'apiKey');
      if (meaningful.length === 0 && !ep.apiKey) { result.unchanged.push(ep.label); continue; }
      await updateEndpoint(existing.id, patch as any);
      (meaningful.length ? result.updated : result.unchanged).push(ep.label);
    } catch (err: any) {
      result.failed.push({ label: ep.label, error: String(err?.message ?? err) });
      logger.warn(`model-profile: could not register the self-hosted endpoint "${ep.label}" (${err?.message ?? err})`);
    }
  }
  clearModelRoleCache();
  logger.info(
    `model-profile: self-hosted endpoints — created [${result.created.join(', ')}] updated [${result.updated.join(', ')}] ` +
      `unchanged [${result.unchanged.join(', ')}]${result.failed.length ? ` failed [${result.failed.map(f => f.label).join(', ')}]` : ''}; ` +
      `seats default to: ${Object.entries(plan.specs).map(([k, v]) => `${k}=${v}`).join(' ') || '(none)'}`,
  );
  return result;
}
