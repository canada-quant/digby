'use client';

/**
 * One agent's page (SUP-2) — clean URL /agents/<id> (proxy.ts rewrites the
 * whole /agents segment). The body is AgentDetail.
 */

import { useParams } from 'next/navigation';
import { AgentsShell } from '../AgentsShell';
import { AgentDetail } from '../AgentDetail';

export default function AgentPage() {
  const params = useParams<{ id: string }>();
  const id = typeof params?.id === 'string' ? params.id : '';
  return (
    <AgentsShell title="Agent" back={{ href: '/agents', label: 'Back to agents' }}>
      {id ? <AgentDetail agentId={id} /> : null}
    </AgentsShell>
  );
}
