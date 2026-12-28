jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { userSkill: { findMany: jest.fn(async () => []) } },
}));

import prisma from '../../../config/database';
import {
  parseBlueprintIntervalSec,
  parseSkillBlueprint,
  renderSkillBlueprint,
  validateBlueprintCron,
} from './skill-blueprint';
import {
  analyzeSkillLibraryHygiene,
  buildUserSkillHygieneReport,
  jaccardSimilarity,
  SKILL_HYGIENE_DEFAULTS,
  tokenizeSkillText,
} from './skill-hygiene';

describe('skill-blueprint parser & renderer', () => {
  it('parses portable SKILL.md blueprint with interval schedule, inputs, tags, category, and version', () => {
    const md = [
      '---',
      'name: morning-inbox-brief',
      'description: Summarize urgent overnight emails and calendar conflicts',
      'category: productivity',
      'version: "1.2.0"',
      'tags: [email, calendar, daily]',
      'inputs:',
      '  - mailbox: Target mailbox label',
      '  - max_items?: Maximum threads to summarize',
      'schedule:',
      '  every: 6h',
      '  timezone: America/Vancouver',
      '  prompt: Prepare my 6-hour inbox brief.',
      '---',
      '',
      '## Steps',
      '1. List unread messages.',
      '2. Summarize urgent follow-ups.',
    ].join('\n');

    const res = parseSkillBlueprint(md);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.blueprint.name).toBe('morning-inbox-brief');
    expect(res.blueprint.category).toBe('productivity');
    expect(res.blueprint.version).toBe('1.2.0');
    expect(res.blueprint.tags).toEqual(['email', 'calendar', 'daily']);
    expect(res.blueprint.inputs).toEqual([
      { name: 'mailbox', required: true, description: 'Target mailbox label' },
      { name: 'max_items', required: false, description: 'Maximum threads to summarize' },
    ]);
    expect(res.blueprint.schedule).toEqual({
      kind: 'interval',
      intervalSec: 21_600,
      every: '6h',
      timezone: 'America/Vancouver',
      prompt: 'Prepare my 6-hour inbox brief.',
    });
  });

  it('validates 5-field cron schedules and rejects all <5m bypasses, wrap-around storms, and out-of-range fields', () => {
    expect(validateBlueprintCron('0 9 * * 1-5')).toEqual({ ok: true, cron: '0 9 * * 1-5' });
    expect(validateBlueprintCron('*/5 * * * *')).toEqual({ ok: true, cron: '*/5 * * * *' });
    expect(validateBlueprintCron('5/5 * * * *')).toEqual({ ok: true, cron: '5/5 * * * *' });
    expect(validateBlueprintCron('*/15 * * * *')).toEqual({ ok: true, cron: '*/15 * * * *' });
    expect(validateBlueprintCron('0,15,30,45 * * * *')).toEqual({ ok: true, cron: '0,15,30,45 * * * *' });
    expect(validateBlueprintCron('30 8 15 6 0,7')).toEqual({ ok: true, cron: '30 8 15 6 0,7' });

    for (const bad of [
      '* * * * *',
      '*/2 * * * *',
      '*/3 * * * *',
      '*/4 * * * *',
      '*/0 * * * *',
      '0-59 * * * *',
      '0-59/1 * * * *',
      '0-59/2 * * * *',
      '0-59/4 * * * *',
      '0/1 * * * *',
      '0/4 * * * *',
      '0,1,2,3,4,5 * * * *',
      '0,3,6 * * * *',
      '0,58 * * * *',
      '*,0-59 * * * *',
      '*/5,0-59 * * * *',
      '99 99 99 99 99',
      '60-59 * * * *',
      '0 24 * * *',
      '0 9 0 * *',
      '0 9 * 13 *',
      '0 9 * * 8',
      '0 9 * *',
      '0 9 * * * *',
    ]) {
      expect({ bad, ok: validateBlueprintCron(bad).ok }).toEqual({ bad, ok: false });
    }

    expect(parseBlueprintIntervalSec('5m')).toEqual({ seconds: 300, normalized: '5m' });
    expect(parseBlueprintIntervalSec('every 6h')).toEqual({ seconds: 21_600, normalized: '6h' });
    expect('error' in parseBlueprintIntervalSec('2m')).toBe(true);
    expect('error' in parseBlueprintIntervalSec('90d')).toBe(true);

    const tightMd = [
      '---',
      'name: runaway-poll',
      'description: Too fast',
      'schedule:',
      '  every: 1m',
      '---',
      'Body text',
    ].join('\n');
    expect(parseSkillBlueprint(tightMd).ok).toBe(false);
  });

  it('supports compact inline schedule ("every 6h", "6h", cron), flat schedule_* fields, 1-space indent, and rejects every+cron or bogus timezones', () => {
    // Compact inline "every 6h"
    const compactEvery = parseSkillBlueprint([
      '---',
      'name: compact-every',
      'description: Inline interval',
      'schedule: every 6h',
      '---',
      'Run check.',
    ].join('\n'));
    expect(compactEvery.ok).toBe(true);
    if (compactEvery.ok) expect(compactEvery.blueprint.schedule).toEqual({ kind: 'interval', intervalSec: 21_600, every: '6h' });

    // Compact inline cron
    const compactCron = parseSkillBlueprint([
      '---',
      'name: compact-cron',
      'description: Inline cron',
      'schedule: "0 9 * * 1-5"',
      '---',
      'Run check.',
    ].join('\n'));
    expect(compactCron.ok).toBe(true);
    if (compactCron.ok) expect(compactCron.blueprint.schedule).toEqual({ kind: 'cron', cron: '0 9 * * 1-5' });

    // Flat schedule_* scalars
    const flat = parseSkillBlueprint([
      '---',
      'name: flat-sched',
      'description: Flat keys',
      'schedule_every: 30m',
      'schedule_timezone: America/Toronto',
      'schedule_prompt: Check status',
      '---',
      'Run check.',
    ].join('\n'));
    expect(flat.ok).toBe(true);
    if (flat.ok) {
      expect(flat.blueprint.schedule).toEqual({
        kind: 'interval',
        intervalSec: 1800,
        every: '30m',
        timezone: 'America/Toronto',
        prompt: 'Check status',
      });
    }

    // 1-space indented nested block (matches skill-md.ts childrenFrom)
    const oneSpace = parseSkillBlueprint([
      '---',
      'name: one-space',
      'description: Single space indent',
      'schedule:',
      ' every: 6h',
      '---',
      'Run check.',
    ].join('\n'));
    expect(oneSpace.ok).toBe(true);
    if (oneSpace.ok) expect(oneSpace.blueprint.schedule).toEqual({ kind: 'interval', intervalSec: 21_600, every: '6h' });

    // Both every and cron -> error
    expect(parseSkillBlueprint([
      '---',
      'name: both-sched',
      'description: Conflict',
      'schedule:',
      '  every: 6h',
      '  cron: "0 9 * * *"',
      '---',
      'Body',
    ].join('\n')).ok).toBe(false);

    // Compact schedule combined with schedule_every -> rejected (no silent drop)
    expect(parseSkillBlueprint([
      '---',
      'name: mixed-sched',
      'description: Conflict',
      'schedule: "0 9 * * *"',
      'schedule_every: 10m',
      '---',
      'Body',
    ].join('\n')).ok).toBe(false);

    // Invalid IANA timezone ("Foo/Bar") -> rejected by Intl.DateTimeFormat
    expect(parseSkillBlueprint([
      '---',
      'name: bad-tz',
      'description: Invalid tz',
      'schedule:',
      '  every: 6h',
      '  timezone: Foo/Bar',
      '---',
      'Body',
    ].join('\n')).ok).toBe(false);
  });

  it('rejects prototype-pollution frontmatter keys (__proto__, constructor, prototype) without mutating Object.prototype', () => {
    const nestedProto = [
      '---',
      'name: proto-map',
      'description: Prototype pollution test',
      '__proto__:',
      '  shell: /bin/sh',
      '---',
      'x',
    ].join('\n');
    const r1 = parseSkillBlueprint(nestedProto);
    expect(r1.ok).toBe(false);
    expect(({} as any).shell).toBeUndefined();

    const listProto = [
      '---',
      'name: proto-list',
      'description: Prototype list test',
      '__proto__:',
      '  - x',
      '---',
      'x',
    ].join('\n');
    const r2 = parseSkillBlueprint(listProto);
    expect(r2.ok).toBe(false);
    expect(({} as any).push).toBeUndefined();

    const ctorPayload = [
      '---',
      'name: ctor-test',
      'description: Constructor key test',
      'constructor:',
      '  polluted: yes',
      '---',
      'x',
    ].join('\n');
    expect(parseSkillBlueprint(ctorPayload).ok).toBe(false);
    expect(({} as any).polluted).toBeUndefined();

    const nestedKeyProto = [
      '---',
      'name: nested-proto',
      'description: Nested forbidden key test',
      'schedule:',
      '  __proto__: bad',
      '---',
      'x',
    ].join('\n');
    expect(parseSkillBlueprint(nestedKeyProto).ok).toBe(false);
  });

  it('round-trips rendered skill blueprints cleanly', () => {
    const rendered = renderSkillBlueprint({
      name: 'release-check',
      description: 'Verify build artifacts before tagging',
      category: 'engineering',
      version: '2.0.0',
      tags: ['ci', 'release'],
      schedule: { kind: 'cron', cron: '30 8 * * 1-5', timezone: 'UTC', prompt: 'Check nightly builds' },
      body: 'Run the release checklist and report failures.',
    });
    const reparsed = parseSkillBlueprint(rendered);
    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) return;
    expect(reparsed.blueprint.name).toBe('release-check');
    expect(reparsed.blueprint.schedule).toEqual({
      kind: 'cron',
      cron: '30 8 * * 1-5',
      timezone: 'UTC',
      prompt: 'Check nightly builds',
    });
  });
});

describe('skill-hygiene analyzer', () => {
  it('detects near-duplicate bodies, overlapping triggers, oversized bodies, and stale skills', () => {
    const now = new Date('2026-12-28T00:00:00Z');
    const oldDate = new Date('2026-06-01T00:00:00Z');
    const report = analyzeSkillLibraryHygiene(
      [
        {
          id: 's-1',
          name: 'pr-review-checklist',
          description: 'Review pull requests for security regressions and test coverage',
          body: 'Inspect git diff for SQL injection, auth bypass, missing unit tests, and error handling regressions.',
          updatedAt: now,
        },
        {
          id: 's-2',
          name: 'pull-request-audit',
          description: 'Review pull requests for security regressions and unit test coverage',
          body: 'Inspect git diff for SQL injection, auth bypass, missing unit tests, and error handling regressions.',
          updatedAt: now,
        },
        {
          id: 's-3',
          name: 'huge-legacy-runbook',
          description: 'Legacy deployment checklist',
          body: 'Detailed deployment verification steps. '.repeat(600),
          updatedAt: oldDate,
        },
      ],
      { now },
    );

    expect(report.analyzedSkills).toBe(3);
    expect(report.duplicates).toHaveLength(1);
    expect(report.duplicates[0].reason).toBe('near_duplicate_body');
    expect(report.duplicates[0].similarity).toBeGreaterThanOrEqual(0.55);
    expect(report.oversized).toHaveLength(1);
    expect(report.oversized[0].name).toBe('huge-legacy-runbook');
    expect(report.stale).toHaveLength(1);
    expect(report.stale[0].name).toBe('huge-legacy-runbook');
    expect(report.stale[0].daysSinceUpdate).toBeGreaterThan(180);

    expect(jaccardSimilarity(tokenizeSkillText('alpha beta gamma'), tokenizeSkillText('alpha beta delta'))).toBeCloseTo(
      0.5,
      2,
    );
  });

  it('detects overlapping_description with distinct bodies, enforces strict > boundaries, and scopes buildUserSkillHygieneReport by userId', async () => {
    const now = new Date('2026-12-28T00:00:00Z');
    const exact90Days = new Date(now.getTime() - SKILL_HYGIENE_DEFAULTS.staleDays * 24 * 3600 * 1000);
    const over90Days = new Date(now.getTime() - (SKILL_HYGIENE_DEFAULTS.staleDays + 1) * 24 * 3600 * 1000);

    const report = analyzeSkillLibraryHygiene(
      [
        {
          id: 'd-1',
          name: 'invoice-triage-a',
          description: 'Triage incoming supplier invoices and verify payment due dates',
          body: 'Open accounting ledger, verify vendor banking hash, attach receipts, archive folder.',
          updatedAt: exact90Days,
        },
        {
          id: 'd-2',
          name: 'invoice-triage-b',
          description: 'Triage incoming supplier invoices and verify payment due dates',
          body: 'Download PDF statements, reconcile quarterly tax codes, summarize discrepancies in Slack.',
          updatedAt: over90Days,
        },
        {
          id: 'b-exact',
          name: 'exact-16kb',
          description: 'Exactly at 16 KB boundary',
          body: 'a'.repeat(SKILL_HYGIENE_DEFAULTS.oversizedBytes),
          updatedAt: now,
        },
        {
          id: 'b-over',
          name: 'over-16kb',
          description: 'One byte over 16 KB boundary',
          body: 'b'.repeat(SKILL_HYGIENE_DEFAULTS.oversizedBytes + 1),
          updatedAt: now,
        },
      ],
      { now },
    );

    expect(report.duplicates).toEqual([
      expect.objectContaining({ reason: 'overlapping_description' }),
    ]);
    expect(report.oversized.map((o) => o.id)).toEqual(['b-over']);
    expect(report.stale.map((s) => s.id)).toEqual(['d-2']);

    // buildUserSkillHygieneReport queries strictly scoped by { userId } with bounded take
    const findMany = prisma.userSkill.findMany as jest.Mock;
    findMany.mockResolvedValueOnce([
      { id: 'u1', name: 'my-skill', description: 'Helper', body: 'Step 1', updatedAt: now },
    ]);
    const built = await buildUserSkillHygieneReport('user-scoped-42');
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: 'user-scoped-42' },
      take: 100,
    }));
    expect(built.analyzedSkills).toBe(1);
  });
});
