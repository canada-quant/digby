/**
 * The home-screen widget snapshot (SUP-8) — pure, unit-tested
 * (widget-snapshot.test.ts).
 *
 * The app turns GET /named-agents/widget-summary into this compact JSON and
 * writes it where the widgets can read it without the app running:
 *
 *   iOS      App Group UserDefaults (group.ai.digby.mobile), key WIDGET_SNAPSHOT_KEY
 *            → targets/widget (WidgetKit, Swift) and the App Intents' agent list
 *   Android  SharedPreferences (modules/digby-native), same key
 *            → widgets/AgentWidget.tsx (react-native-android-widget)
 *
 * NO SECRETS, NO CONTENT: that storage sits outside the Keychain / Keystore
 * and the widget shows on the home screen, so the snapshot carries the agent's
 * id, emoji, name, status and counts — never a token, a finding title, an
 * approval summary, a question or an email. sanitizeSnapshot is the gate: it
 * rebuilds the object field by field from an allow-list, so a server that
 * ever added a field could not leak it into widget storage.
 *
 * The labels are written pre-translated (the user's app language), so the
 * native widgets need no localization tables of their own.
 */

import type { WidgetSummary } from '@digby/api';

export const WIDGET_SNAPSHOT_KEY = 'digby.widget.v1';
export const APP_GROUP = 'group.ai.digby.mobile';
/** The iOS widget kind (targets/widget/AgentWidget.swift) and the Android widget name (app.config.js). */
export const IOS_WIDGET_KIND = 'DigbyAgentWidget';
export const ANDROID_WIDGET_NAME = 'AgentWidget';

export interface WidgetAgent {
  id: string;
  name: string;
  emoji: string;
  status: 'active' | 'paused' | 'stopped';
  running: boolean;
  findings: number;
  approvals: number;
  /** ISO time or null. */
  lastActivityAt: string | null;
}

export interface WidgetLabels {
  active: string;
  paused: string;
  stopped: string;
  findings: string;
  approvals: string;
  lastActivity: string;
  never: string;
  pickAgent: string;
  signedOut: string;
  noAgents: string;
}

export interface WidgetSnapshot {
  v: 1;
  /** False after sign-out: the widgets show "Open Digby to sign in" and no agent data. */
  signedIn: boolean;
  updatedAt: string;
  locale: 'en-CA' | 'fr-CA';
  agents: WidgetAgent[];
  labels: WidgetLabels;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_AGENTS = 50;
const clampCount = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.min(999, Math.floor(n)) : 0);
const oneLine = (s: unknown, max: number) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : '');
const isoOrNull = (s: unknown) => (typeof s === 'string' && !Number.isNaN(Date.parse(s)) ? new Date(s).toISOString() : null);

export function toWidgetSnapshot(summary: WidgetSummary, ctx: { locale: 'en-CA' | 'fr-CA'; labels: WidgetLabels; now?: Date }): WidgetSnapshot {
  return sanitizeSnapshot({
    v: 1,
    signedIn: true,
    updatedAt: (ctx.now ?? new Date()).toISOString(),
    locale: ctx.locale,
    labels: ctx.labels,
    agents: (summary?.agents ?? []).map((a) => ({
      id: a.id,
      name: a.name,
      emoji: a.emoji ?? '',
      status: a.status,
      running: a.running,
      findings: a.openFindings,
      // What waits on the owner for this agent: staged approvals and its open questions.
      approvals: (a.pendingApprovals ?? 0) + (a.openQuestions ?? 0),
      lastActivityAt: a.lastActivityAt,
    })),
  });
}

/** The snapshot written on sign-out: no agents, just the labels. */
export function signedOutSnapshot(ctx: { locale: 'en-CA' | 'fr-CA'; labels: WidgetLabels; now?: Date }): WidgetSnapshot {
  return sanitizeSnapshot({ v: 1, signedIn: false, updatedAt: (ctx.now ?? new Date()).toISOString(), locale: ctx.locale, labels: ctx.labels, agents: [] });
}

/** Rebuild from an allow-list (the only path into widget storage). */
export function sanitizeSnapshot(input: unknown): WidgetSnapshot {
  const s = (input && typeof input === 'object' ? input : {}) as Record<string, any>;
  const labelsIn = (s.labels && typeof s.labels === 'object' ? s.labels : {}) as Record<string, unknown>;
  const labels = {} as WidgetLabels;
  for (const k of ['active', 'paused', 'stopped', 'findings', 'approvals', 'lastActivity', 'never', 'pickAgent', 'signedOut', 'noAgents'] as const) {
    labels[k] = oneLine(labelsIn[k], 60) || k;
  }
  const signedIn = s.signedIn === true;
  const agents: WidgetAgent[] = [];
  if (signedIn && Array.isArray(s.agents)) {
    for (const a of s.agents.slice(0, MAX_AGENTS)) {
      if (!a || typeof a !== 'object' || typeof a.id !== 'string' || !ID.test(a.id)) continue;
      agents.push({
        id: a.id,
        name: oneLine(a.name, 80) || '…',
        emoji: oneLine(a.emoji, 16),
        status: a.status === 'active' || a.status === 'stopped' ? a.status : 'paused',
        running: a.running === true,
        findings: clampCount(a.findings),
        approvals: clampCount(a.approvals),
        lastActivityAt: isoOrNull(a.lastActivityAt),
      });
    }
  }
  return {
    v: 1,
    signedIn,
    updatedAt: isoOrNull(s.updatedAt) ?? new Date(0).toISOString(),
    locale: s.locale === 'fr-CA' ? 'fr-CA' : 'en-CA',
    agents,
    labels,
  };
}

/** Parse what a widget read back (bad JSON → a signed-out, empty snapshot). */
export function parseSnapshot(raw: string | null | undefined): WidgetSnapshot {
  if (!raw) return sanitizeSnapshot(null);
  try {
    return sanitizeSnapshot(JSON.parse(raw));
  } catch {
    return sanitizeSnapshot(null);
  }
}
