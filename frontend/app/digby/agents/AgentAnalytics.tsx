'use client';

/**
 * A team agent's ANALYTICS (SUP-6): usage over the last 7 or 30 days, built
 * from records Digby already keeps — runs, tokens and cost, hand-offs,
 * approvals, findings handled and learnings. Managers and the owner see the
 * whole team, per member; a collaborator sees only their own numbers. Counts
 * only — never a message.
 *
 * Every string comes from the `teamAgents` catalog (en-CA / fr-CA); numbers
 * go through useFormat.
 */

import { useCallback, useEffect, useState } from 'react';
import { BarChart3, Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { useFormat, useT } from '@/lib/i18n/client';
import { namedAgentsApi, type AgentAnalytics as Analytics, type NamedAgent } from '@/lib/api/named-agents';
import { EmptyState } from './AgentBits';

const WINDOWS = [7, 30] as const;
const ROLE_KEY = { owner: 'roleOwner', manager: 'roleManager', collaborator: 'roleCollaborator', former: 'roleFormer' } as const;

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-xl border border-line bg-bg-2/40 p-3" data-analytics-tile>
      <p className="text-[11px] font-medium uppercase tracking-wide text-ink-3">{label}</p>
      <p className="mt-1 text-[20px] font-semibold tabular-nums text-ink">{value}</p>
      {sub && <p className="mt-0.5 text-[11px] text-ink-3">{sub}</p>}
    </div>
  );
}

export function AgentAnalytics({ agent }: { agent: Pick<NamedAgent, 'id' | 'name'> }) {
  const t = useT('teamAgents');
  const fmt = useFormat();
  const [days, setDays] = useState<7 | 30>(7);
  const [data, setData] = useState<Analytics | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async (d: 7 | 30) => {
    setLoading(true);
    setError(false);
    try {
      setData(await namedAgentsApi.analytics(agent.id, d));
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [agent.id]);
  useEffect(() => { void load(days); }, [load, days]);

  const n = (v: number) => fmt.number(v);
  const usd = (v: number) => fmt.number(v, { style: 'currency', currency: 'USD', maximumFractionDigits: v < 1 ? 4 : 2 });

  if (loading && !data) return <div className="flex justify-center py-12 text-ink-3" aria-busy="true"><Loader2 className="size-5 animate-spin" aria-label={t('loadingAnalytics')} /></div>;
  if (error || !data) return <LoadErrorState message={t('analyticsLoadFailed')} onRetry={() => void load(days)} retrying={loading} />;

  const team = data.scope === 'team';
  const tot = data.totals;
  const nothing = tot.runs === 0 && tot.handoffs === 0 && tot.approvalsAsked === 0 && tot.learningsProposed === 0 && tot.learningsApproved === 0;
  return (
    <section aria-label={t('analyticsTab')} className="space-y-4" data-agent-analytics data-analytics-scope={data.scope}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-[12.5px] text-ink-2">{team ? t('analyticsTeamIntro', { name: agent.name }) : t('analyticsSelfIntro', { name: agent.name })}</p>
        <div className="inline-flex rounded-md border border-line p-0.5" role="group" aria-label={t('windowLabel')}>
          {WINDOWS.map((w) => (
            <button
              key={w}
              type="button"
              aria-pressed={days === w}
              onClick={() => setDays(w)}
              className={cn('rounded px-2.5 py-1 text-[12px]', days === w ? 'bg-brand-soft font-medium text-brand-text' : 'text-ink-2 hover:bg-hover')}
            >
              {t('lastDays', { days: w })}
            </button>
          ))}
        </div>
      </div>

      {nothing ? (
        <EmptyState icon={BarChart3} title={t('analyticsEmptyTitle')} body={t('analyticsEmptyBody', { days })} />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
            <Tile label={t('tileRuns')} value={n(tot.runs)} sub={team ? t('tileActiveMembers', { count: tot.activeMembers }) : undefined} />
            <Tile label={t('tileTokens')} value={n(tot.tokensIn + tot.tokensOut)} sub={t('tileTokensSplit', { inTokens: n(tot.tokensIn), outTokens: n(tot.tokensOut) })} />
            <Tile label={t('tileCost')} value={tot.costKnown ? usd(tot.costUsd) : t('costUnknown')} sub={tot.costKnown ? undefined : t('costUnknownHelp')} />
            <Tile label={t('tileHandoffs')} value={n(tot.handoffs)} />
            <Tile label={t('tileApprovals')} value={n(tot.approvalsAsked)} sub={t('tileApprovedOf', { approved: n(tot.approvalsApproved) })} />
            {team && tot.ownerAccountApprovals && tot.ownerAccountApprovals.asked > 0 && (
              <Tile label={t('tileOwnerApprovals')} value={n(tot.ownerAccountApprovals.asked)} sub={t('tileApprovedOf', { approved: n(tot.ownerAccountApprovals.approved) })} />
            )}
            <Tile label={t('tileLearnings')} value={n(tot.learningsProposed)} sub={t('tileLearningsApproved', { approved: n(tot.learningsApproved) })} />
            {team && typeof tot.findingsHandled === 'number' && <Tile label={t('tileFindings')} value={n(tot.findingsHandled)} />}
          </div>

          {team && (
            <div className="rounded-xl border border-line" data-analytics-members>
              <h3 className="border-b border-line px-4 py-2 text-[13px] font-semibold text-ink">{t('perMember')}</h3>
              {/* Phones: one card per member. */}
              <ul className="divide-y divide-line sm:hidden">
                {data.members.map((m) => (
                  <li key={m.userId} className="px-4 py-2.5 text-[12px]" data-analytics-member={m.userId}>
                    <p className="font-medium text-ink">{m.name} <span className="font-normal text-ink-3">· {t(ROLE_KEY[m.role])}</span></p>
                    <p className="mt-0.5 text-ink-2">{t('memberLine', { runs: n(m.runs), tokens: n(m.tokensIn + m.tokensOut), approvals: n(m.approvalsAsked), learnings: n(m.learningsProposed) })}</p>
                  </li>
                ))}
              </ul>
              <div className="hidden sm:block">
                <table className="w-full text-left text-[12px]">
                  <thead className="text-[11px] uppercase tracking-wide text-ink-3">
                    <tr>
                      <th scope="col" className="px-4 py-2 font-medium">{t('colMember')}</th>
                      <th scope="col" className="px-2 py-2 text-right font-medium">{t('colRuns')}</th>
                      <th scope="col" className="px-2 py-2 text-right font-medium">{t('colTokens')}</th>
                      <th scope="col" className="px-2 py-2 text-right font-medium">{t('colCost')}</th>
                      <th scope="col" className="px-2 py-2 text-right font-medium">{t('colHandoffs')}</th>
                      <th scope="col" className="px-2 py-2 text-right font-medium">{t('colApprovals')}</th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">{t('colLearnings')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {data.members.map((m) => (
                      <tr key={m.userId} data-analytics-member={m.userId}>
                        <td className="px-4 py-2"><span className="font-medium text-ink">{m.name}</span> <span className="text-ink-3">· {t(ROLE_KEY[m.role])}</span></td>
                        <td className="px-2 py-2 text-right tabular-nums">{n(m.runs)}</td>
                        <td className="px-2 py-2 text-right tabular-nums">{n(m.tokensIn + m.tokensOut)}</td>
                        <td className="px-2 py-2 text-right tabular-nums">{tot.costKnown ? usd(m.costUsd) : t('dash')}</td>
                        <td className="px-2 py-2 text-right tabular-nums">{n(m.handoffs)}</td>
                        <td className="px-2 py-2 text-right tabular-nums">{t('ofApproved', { asked: n(m.approvalsAsked), approved: n(m.approvalsApproved) })}</td>
                        <td className="px-4 py-2 text-right tabular-nums">{t('ofApproved', { asked: n(m.learningsProposed), approved: n(m.learningsApproved) })}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
      <p className="text-[11px] text-ink-3">{t('analyticsPrivacy')}</p>
    </section>
  );
}
