/// <reference types="node" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { hourLabel, relativeTime } from './format';

const now = new Date('2026-11-20T12:00:00Z');

test('relative time goes through Intl in both languages', () => {
  assert.equal(relativeTime('2026-11-20T11:59:30Z', now, 'en-CA', 'just now'), 'just now');
  assert.equal(relativeTime('2026-11-20T11:55:00Z', now, 'en-CA', 'just now'), '5 minutes ago');
  assert.equal(relativeTime('2026-11-19T12:00:00Z', now, 'en-CA', 'just now'), 'yesterday');
  assert.equal(relativeTime('2026-11-20T11:55:00Z', now, 'fr-CA', 'à l’instant'), 'il y a 5 minutes');
  assert.equal(relativeTime(null, now, 'en-CA', 'just now'), null);
  assert.equal(relativeTime('garbage', now, 'en-CA', 'just now'), null);
});

test('hour labels follow the locale clock', () => {
  assert.match(hourLabel(22, 'en-CA'), /10/);
  assert.match(hourLabel(22, 'fr-CA'), /22/);
});

test('relative time works on Hermes iOS when Intl.RelativeTimeFormat is absent', () => {
  const orig = Intl.RelativeTimeFormat;
  try {
    (Intl as unknown as { RelativeTimeFormat?: unknown }).RelativeTimeFormat = undefined;
    assert.equal(relativeTime('2026-11-20T11:55:00Z', now, 'en-CA', 'just now'), '5 minutes ago');
    assert.equal(relativeTime('2026-11-19T12:00:00Z', now, 'en-CA', 'just now'), 'yesterday');
    assert.equal(relativeTime('2026-11-20T11:55:00Z', now, 'fr-CA', 'à l’instant'), 'il y a 5 minutes');
    assert.equal(relativeTime('2026-11-19T12:00:00Z', now, 'fr-CA', 'à l’instant'), 'hier');
  } finally {
    (Intl as unknown as { RelativeTimeFormat?: unknown }).RelativeTimeFormat = orig;
  }
});
