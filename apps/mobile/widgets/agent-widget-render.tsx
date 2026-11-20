/**
 * The Android home-screen widget, one per agent (SUP-8). Rendered by the app's
 * own headless JS (react-native-android-widget) from the counts-only snapshot
 * in SharedPreferences — it never calls the network and never sees a token.
 *
 * Shows the agent's emoji and name, active / paused, open findings, what waits
 * on you (approvals + questions) and the last activity. Tapping opens
 * digby://agent/<id>; an unconfigured widget opens the configuration screen
 * (reconfigure by long-pressing the widget).
 */

import React from 'react';
import { FlexWidget, TextWidget } from 'react-native-android-widget';
import { relativeTime } from '../lib/format';
import { agentUrl } from '../lib/deep-links';
import { readSharedString, readWidgetSnapshot } from '../lib/widget-storage';
import type { WidgetAgent, WidgetSnapshot } from '../lib/widget-snapshot';

export const widgetAgentKey = (widgetId: number) => `digby.widget.agent.${widgetId}`;

type Hex = `#${string}`;
interface WidgetColors { bg: Hex; text: Hex; muted: Hex; accent: Hex; chip: Hex; paused: Hex }
const LIGHT: WidgetColors = { bg: '#FFFFFF', text: '#0F172A', muted: '#475569', accent: '#7C3AED', chip: '#EDE9FE', paused: '#B45309' };
const DARK: WidgetColors = { bg: '#111827', text: '#F8FAFC', muted: '#CBD5E1', accent: '#A78BFA', chip: '#2E1065', paused: '#FBBF24' };

function Count({ value, label, c }: { value: number; label: string; c: WidgetColors }) {
  return (
    <FlexWidget style={{ flexDirection: 'column', marginRight: 16 }}>
      <TextWidget text={String(value)} style={{ fontSize: 20, fontWeight: 'bold', color: c.text }} />
      <TextWidget text={label} style={{ fontSize: 12, color: c.muted }} maxLines={1} truncate="END" />
    </FlexWidget>
  );
}

function Message({ text, c, uri }: { text: string; c: WidgetColors; uri?: string }) {
  return (
    <FlexWidget
      style={{ height: 'match_parent', width: 'match_parent', backgroundColor: c.bg, borderRadius: 16, padding: 16, justifyContent: 'center' }}
      clickAction={uri ? 'OPEN_URI' : 'OPEN_APP'}
      clickActionData={uri ? { uri } : undefined}
      accessibilityLabel={text}
    >
      <TextWidget text={text} style={{ fontSize: 14, color: c.text }} maxLines={3} truncate="END" />
    </FlexWidget>
  );
}

function AgentCard({ agent, snap, c }: { agent: WidgetAgent; snap: WidgetSnapshot; c: WidgetColors }) {
  const L = snap.labels;
  const status = agent.status === 'active' ? L.active : agent.status === 'stopped' ? L.stopped : L.paused;
  const when = relativeTime(agent.lastActivityAt, new Date(), snap.locale, '·') ?? L.never;
  const title = `${agent.emoji ? `${agent.emoji} ` : ''}${agent.name}`;
  return (
    <FlexWidget
      style={{ height: 'match_parent', width: 'match_parent', backgroundColor: c.bg, borderRadius: 16, padding: 14, flexDirection: 'column', justifyContent: 'space-between' }}
      clickAction="OPEN_URI"
      clickActionData={{ uri: agentUrl(agent.id) }}
      accessibilityLabel={`${title}, ${status}, ${agent.findings} ${L.findings}, ${agent.approvals} ${L.approvals}`}
    >
      <FlexWidget style={{ flexDirection: 'column' }}>
        <TextWidget text={title} style={{ fontSize: 16, fontWeight: 'bold', color: c.text }} maxLines={1} truncate="END" />
        <TextWidget text={status} style={{ fontSize: 12, color: agent.status === 'active' ? c.accent : c.paused }} />
      </FlexWidget>
      <FlexWidget style={{ flexDirection: 'row' }}>
        <Count value={agent.findings} label={L.findings} c={c} />
        <Count value={agent.approvals} label={L.approvals} c={c} />
      </FlexWidget>
      <TextWidget text={`${L.lastActivity} · ${when}`} style={{ fontSize: 11, color: c.muted }} maxLines={1} truncate="END" />
    </FlexWidget>
  );
}

function tree(widgetId: number, snap: WidgetSnapshot, c: WidgetColors): React.JSX.Element {
  if (!snap.signedIn) return <Message text={snap.labels.signedOut} c={c} />;
  const agentId = readSharedString(widgetAgentKey(widgetId));
  const agent = snap.agents.find((a) => a.id === agentId) ?? (snap.agents.length === 1 ? snap.agents[0] : undefined);
  if (!agent) return <Message text={snap.agents.length ? snap.labels.pickAgent : snap.labels.noAgents} c={c} uri={snap.agents.length ? undefined : 'digby://agents'} />;
  return <AgentCard agent={agent} snap={snap} c={c} />;
}

/** Light and dark trees for one placed widget. */
export function renderAgentWidget(widgetId: number): { light: React.JSX.Element; dark: React.JSX.Element } {
  const snap = readWidgetSnapshot();
  return { light: tree(widgetId, snap, LIGHT), dark: tree(widgetId, snap, DARK) };
}
