jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { userSkill: { findMany: jest.fn(async () => []) } },
}));

import {
  parseBlueprintIntervalSec,
  parseSkillBlueprint,
  renderSkillBlueprint,
  validateBlueprintCron,
} from './skill-blueprint';
import {
  analyzeSkillLibraryHygiene,
  jaccardSimilarity,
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

  it('validates 5-field cron schedules and rejects tight <5m intervals or every-minute cron storms', () => {
    expect(validateBlueprintCron('0 9 * * 1-5')).toEqual({ ok: true, cron: '0 9 * * 1-5' });
    expect(validateBlueprintCron('*/15 * * * *')).toEqual({ ok: true, cron: '*/15 * * * *' });
    expect(validateBlueprintCron('* * * * *').ok).toBe(false);
    expect(validateBlueprintCron('*/2 * * * *').ok).toBe(false);
    expect(validateBlueprintCron('0 9 * *').ok).toBe(false);

    expect(parseBlueprintIntervalSec('5m')).toEqual({ seconds: 300, normalized: '5m' });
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
});
