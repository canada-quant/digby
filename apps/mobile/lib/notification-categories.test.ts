/// <reference types="node" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTION_OPEN, ACTION_REVIEW, ACTION_SNOOZE, CATEGORY_APPROVAL, CATEGORY_DEFAULT, categoryDefinitions } from './notification-categories';

const defs = categoryDefinitions({ open: 'Open', review: 'Review', snooze: 'Snooze 1 hour' });

test('the categories the backend names exist (push/mobile-push.ts MOBILE_NOTIFICATION_CATEGORY)', () => {
  assert.deepEqual(defs.map((d) => d.identifier).sort(), [CATEGORY_APPROVAL, CATEGORY_DEFAULT].sort());
  assert.equal(CATEGORY_APPROVAL, 'digby.approval');
  assert.equal(CATEGORY_DEFAULT, 'digby.default');
});

test('NO lock-screen approve or deny: only Open / Review / Snooze', () => {
  for (const d of defs) {
    for (const a of d.actions) {
      assert.ok([ACTION_OPEN, ACTION_REVIEW, ACTION_SNOOZE].includes(a.identifier), a.identifier);
      assert.doesNotMatch(`${a.identifier} ${a.buttonTitle}`, /approv|deny|confirm|allow|reject|accept/i);
    }
  }
});

test('Review and Open bring the app forward (the card is acted on in the app); Snooze does not', () => {
  const approval = defs.find((d) => d.identifier === CATEGORY_APPROVAL)!;
  assert.deepEqual(approval.actions.map((a) => [a.identifier, a.options.opensAppToForeground]), [[ACTION_REVIEW, true], [ACTION_SNOOZE, false]]);
  const general = defs.find((d) => d.identifier === CATEGORY_DEFAULT)!;
  assert.deepEqual(general.actions.map((a) => [a.identifier, a.options.opensAppToForeground]), [[ACTION_OPEN, true], [ACTION_SNOOZE, false]]);
});
