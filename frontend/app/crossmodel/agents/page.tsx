'use client';

/**
 * Agents (SUP-2) — the page behind the sidebar's "Agents" entry (clean URL
 * /agents, proxy.ts APP_SUB_PATHS). Two tabs: your agents, and ONE activity
 * view across all of them. An agent's own page is /agents/<id>.
 */

import { useState } from 'react';
import { Activity, Workflow } from 'lucide-react';
import { ScrollableTabBar, type ScrollableTab } from '@/components/ui/scrollable-tab-bar';
import { ActivityFeed } from './ActivityFeed';
import { AgentsShell } from './AgentsShell';
import { AgentsView } from './AgentsView';

type AgentsTab = 'agents' | 'activity';

const TABS: ScrollableTab<AgentsTab>[] = [
  { id: 'agents', label: 'Agents', icon: Workflow },
  { id: 'activity', label: 'Activity', icon: Activity },
];

export default function AgentsPage() {
  const [editing, setEditing] = useState(false);
  const [tab, setTab] = useState<AgentsTab>(() => {
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('tab') === 'activity') return 'activity';
    return 'agents';
  });
  const changeTab = (t: AgentsTab) => {
    setTab(t);
    try {
      const url = new URL(window.location.href);
      if (t === 'activity') url.searchParams.set('tab', 'activity');
      else url.searchParams.delete('tab');
      window.history.replaceState(null, '', url.toString());
    } catch { /* the tab still switches */ }
  };

  return (
    <AgentsShell
      title="Agents"
      back={{ href: '/', label: 'Back to chats' }}
      tabs={editing ? undefined : <ScrollableTabBar ariaLabel="Agents sections" value={tab} onChange={changeTab} tabs={TABS} />}
    >
      {tab === 'agents' ? <AgentsView onEditingChange={setEditing} /> : <ActivityFeed />}
    </AgentsShell>
  );
}
