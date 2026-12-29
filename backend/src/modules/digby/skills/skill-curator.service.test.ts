import {
  buildDeterministicMergedSkill,
  computeSkillOverlapScore,
  detectSkillOverlaps,
  overlapContentHash,
  overlapPairKey,
} from './skill-curator.service';

describe('skill-curator.service (pure overlap & merge)', () => {
  const releaseNotesA = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'release-notes',
    description: 'Write user-facing release notes from merged pull requests grouped by area.',
    body: [
      '# Release Notes',
      '',
      '1. List merged pull requests since the last tag.',
      '2. Group entries by New, Improved, and Fixed.',
      '3. Skip internal test refactors and ticket hashes.',
    ].join('\n'),
    updatedAt: '2026-12-20T00:00:00.000Z',
  };

  const releaseNotesB = {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'changelog-release-notes',
    description: 'Draft release notes from merged pull requests grouped by user impact.',
    body: [
      '# Release Notes',
      '',
      '1. List merged pull requests since the previous tag.',
      '2. Group entries under New, Improved, and Fixed.',
      '3. Add a breaking-changes callout at the top when needed.',
    ].join('\n'),
    updatedAt: '2026-12-22T00:00:00.000Z',
  };

  const unrelatedSkill = {
    id: '33333333-3333-4333-8333-333333333333',
    name: 'sql-migration-check',
    description: 'Check Postgres DDL migrations for lock safety and zero-downtime rollouts.',
    body: '# SQL Migration Check\n\nVerify CONCURRENTLY on indexes and nullable expand-contract steps.',
    updatedAt: '2026-12-21T00:00:00.000Z',
  };

  it('detects near-duplicate user skills while ignoring unrelated skills', () => {
    const score = computeSkillOverlapScore(releaseNotesA, releaseNotesB);
    expect(score.similarity).toBeGreaterThanOrEqual(0.45);
    expect(score.sharedTopics).toContain('release');

    const unrelatedScore = computeSkillOverlapScore(releaseNotesA, unrelatedSkill);
    expect(unrelatedScore.similarity).toBeLessThan(0.25);

    const proposals = detectSkillOverlaps([releaseNotesA, releaseNotesB, unrelatedSkill]);
    expect(proposals).toHaveLength(1);
    expect(proposals[0].pairKey).toBe(overlapPairKey(releaseNotesA.name, releaseNotesB.name));
  });

  it('respects pin protection: pinned skill is always primary, and two pinned skills are skipped', () => {
    const withOnePinned = detectSkillOverlaps([releaseNotesA, releaseNotesB], {
      pinnedNames: new Set(['release-notes']),
    });
    expect(withOnePinned).toHaveLength(1);
    expect(withOnePinned[0].primaryName).toBe('release-notes');
    expect(withOnePinned[0].secondaryName).toBe('changelog-release-notes');

    const withBothPinned = detectSkillOverlaps([releaseNotesA, releaseNotesB], {
      pinnedNames: new Set(['release-notes', 'changelog-release-notes']),
    });
    expect(withBothPinned).toEqual([]);
  });

  it('respects content-bound dismissals and resurfaces the pair if either skill changes', () => {
    const key = overlapPairKey(releaseNotesA.name, releaseNotesB.name);
    const hash = overlapContentHash(releaseNotesA, releaseNotesB);
    const dismissed = new Map([[key, hash]]);

    expect(detectSkillOverlaps([releaseNotesA, releaseNotesB], { dismissedHashes: dismissed })).toEqual([]);

    const editedB = { ...releaseNotesB, body: `${releaseNotesB.body}\n\n4. Include upgrade commands.` };
    expect(detectSkillOverlaps([releaseNotesA, editedB], { dismissedHashes: dismissed })).toHaveLength(1);
  });

  it('buildDeterministicMergedSkill deduplicates overlapping paragraphs and preserves unique instructions', () => {
    const merged = buildDeterministicMergedSkill(releaseNotesA, releaseNotesB);
    expect(merged.name).toBe('release-notes');
    expect(merged.body).toContain('Skip internal test refactors');
    expect(merged.body).toContain('breaking-changes callout');
    // Should not repeat the H1 heading from secondary.
    expect(merged.body.match(/# Release Notes/g)?.length).toBe(1);
  });
});
