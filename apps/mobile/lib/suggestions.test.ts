// 9fb40fc7: replay — phone-only owner's suggestions must remain visible, addressable and status-labelled.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { FeatureRequest, FeatureRequestCounts } from '@digby/api';
import {
  filterSuggestions,
  suggestionAdminNote,
  suggestionCountsSummary,
  suggestionStatus,
  sortSuggestionsNewestFirst,
} from './suggestions';

function row(id: string, status: string, createdAt = '2026-12-01T00:00:00.000Z'): FeatureRequest {
  return {
    id,
    type: 'feature_request',
    title: id,
    description: '',
    status: status as FeatureRequest['status'],
    priority: 0,
    createdAt,
  } as FeatureRequest;
}

describe('suggestions', () => {
  it('maps every known status to a distinct human label key', () => {
    const expected: Record<string, string> = {
      open: 'statusSubmitted',
      queued: 'statusQueued',
      in_progress: 'statusInProgress',
      awaiting_verification: 'statusAlmostLive',
      deployed_verified: 'statusShipped',
      done: 'statusDone',
      reopened: 'statusReopened',
    };
    const keys = new Set<string>();
    for (const [status, key] of Object.entries(expected)) {
      const got = suggestionStatus(status);
      assert.equal(got.key, key, status);
      assert.ok(got.tone, status);
      keys.add(got.key);
    }
    assert.equal(keys.size, 7, 'every status has a distinct label key');
  });

  it('falls back to the Submitted label for unknown or missing status', () => {
    const fallback = suggestionStatus('nope-ever');
    assert.deepEqual(fallback, { key: 'statusSubmitted', tone: 'neutral' });
    assert.deepEqual(suggestionStatus(undefined), fallback);
    assert.deepEqual(suggestionStatus(null), fallback);
    assert.deepEqual(suggestionStatus('  '), fallback);
  });

  it('is case/whitespace tolerant on status', () => {
    assert.equal(suggestionStatus(' In_Progress ').key, 'statusInProgress');
  });

  it('renders the counts summary as "open · in progress · done"', () => {
    const counts: FeatureRequestCounts = { total: 10, open: 3, in_progress: 2, done: 5 };
    const summary = suggestionCountsSummary(counts, {
      open: (n) => `${n} open`,
      inProgress: (n) => `${n} in progress`,
      done: (n) => `${n} done`,
    });
    assert.equal(summary, '3 open · 2 in progress · 5 done');
  });

  it('skips zero segments and folds shipped tickets into done', () => {
    const counts: FeatureRequestCounts = { total: 3, open: 0, in_progress: 1, done: 1, deployed_verified: 1 };
    assert.equal(
      suggestionCountsSummary(counts, {
        open: (n) => `${n} open`,
        inProgress: (n) => `${n} in progress`,
        done: (n) => `${n} done`,
      }),
      '1 in progress · 2 done'
    );
  });

  it('folds queued and reopened into open, and awaiting verification into in progress', () => {
    const counts: FeatureRequestCounts = { total: 4, open: 0, queued: 1, reopened: 1, awaiting_verification: 1, in_progress: 1, done: 0 };
    assert.equal(
      suggestionCountsSummary(counts, {
        open: (n) => `${n} open`,
        inProgress: (n) => `${n} in progress`,
        done: (n) => `${n} done`,
      }),
      '2 open · 2 in progress'
    );
  });

  it('returns null for missing or all-zero counts', () => {
    const fmt = { open: (n: number) => `${n}`, inProgress: (n: number) => `${n}`, done: (n: number) => `${n}` };
    assert.equal(suggestionCountsSummary(undefined, fmt), null);
    assert.equal(suggestionCountsSummary(null, fmt), null);
    assert.equal(suggestionCountsSummary({ total: 0, open: 0, in_progress: 0, done: 0 }, fmt), null);
  });

  it('handles empty admin notes', () => {
    assert.equal(suggestionAdminNote(null), null);
    assert.equal(suggestionAdminNote(undefined), null);
    assert.equal(suggestionAdminNote(''), null);
    assert.equal(suggestionAdminNote('   \n'), null);
    assert.equal(suggestionAdminNote('  Shipped in v1.2 '), 'Shipped in v1.2');
  });

  it('filters active vs done while keeping done rows in the all view', () => {
    const list = [
      row('a', 'open'),
      row('b', 'done'),
      row('c', 'in_progress'),
      row('d', 'deployed_verified'),
      row('e', 'reopened'),
    ];
    assert.deepEqual(filterSuggestions(list, 'all').map((r) => r.id), ['a', 'b', 'c', 'd', 'e']);
    assert.deepEqual(filterSuggestions(list, 'active').map((r) => r.id), ['a', 'c', 'e']);
    assert.deepEqual(filterSuggestions(list, 'done').map((r) => r.id), ['b', 'd']);
    assert.deepEqual(filterSuggestions(null, 'all'), []);
  });

  it('sorts newest first', () => {
    const sorted = sortSuggestionsNewestFirst([
      row('old', 'open', '2026-01-01T00:00:00.000Z'),
      row('new', 'open', '2026-06-01T00:00:00.000Z'),
      row('bad', 'open', 'not-a-date'),
    ]);
    assert.equal(sorted[0].id, 'new');
    assert.equal(sorted[1].id, 'old');
  });
});
