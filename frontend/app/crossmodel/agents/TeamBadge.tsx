'use client';

/**
 * SUP-6 — a team agent's badge: the viewer's role on it ("Manager",
 * "Collaborator", "Team admin"), or — on the owner's own published agent —
 * the team it is published to. Strings from the `teamAgents` catalog.
 */

import { Users } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n/client';
import type { NamedAgentTeamInfo } from '@/lib/api/named-agents';

export function TeamBadge({ team, className }: { team: NamedAgentTeamInfo; className?: string }) {
  const t = useT('teamAgents');
  const label = team.role === 'owner'
    ? t('badgePublished', { org: team.organization?.name ?? '' })
    : team.role === 'manager' ? t('badgeManager')
      : team.role === 'collaborator' ? t('badgeCollaborator')
        : t('badgeOrgAdmin');
  return (
    <span
      data-team-badge={team.role ?? 'org_admin'}
      title={team.organization ? t('badgeTitle', { org: team.organization.name }) : undefined}
      className={cn('inline-flex max-w-full items-center gap-1 truncate rounded-full border border-brand-ring/40 bg-brand-soft px-2 py-0.5 text-[10.5px] font-medium text-brand-text', className)}
    >
      <Users className="size-3 flex-shrink-0" aria-hidden="true" />
      <span className="truncate">{label}</span>
    </span>
  );
}
