/// <reference types="node" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { agentUrl, hrefFromNotificationData, hrefFromUrl } from './deep-links';

const AGENT = 'a9e00000-0000-4000-8000-000000000001';
const CHAT = 'c4a70000-0000-4000-8000-000000000001';

test('every notification / widget / shortcut URL maps to a route', () => {
  assert.equal(hrefFromUrl(`digby://agent/${AGENT}`), `/agent/${AGENT}`);
  assert.equal(hrefFromUrl(`digby://agent/${AGENT}?tab=findings`), `/agent/${AGENT}?tab=findings`);
  assert.equal(hrefFromUrl(`digby://agent/${AGENT}?tab=activity`), `/agent/${AGENT}?tab=activity`);
  assert.equal(hrefFromUrl(`digby://agent/${AGENT}?tab=evil`), `/agent/${AGENT}`);
  assert.equal(hrefFromUrl('digby://agents'), '/agents');
  assert.equal(hrefFromUrl('digby://inbox'), '/inbox');
  assert.equal(hrefFromUrl(`digby://inbox?chat=${CHAT}`), `/inbox?chat=${CHAT}`);
  assert.equal(hrefFromUrl(`digby://chat/${CHAT}`), `/chat/${CHAT}`);
  assert.equal(hrefFromUrl(`digby://finding/${AGENT}`), `/finding/${AGENT}`);
  assert.equal(hrefFromUrl('digby://chats'), '/chats');
  assert.equal(hrefFromUrl('digby://new-chat'), '/new-chat');
  assert.equal(hrefFromUrl('digby://share'), '/share');
  assert.equal(
    hrefFromUrl('digby://share?url=https%3A%2F%2Fexample.com%2Fpost&title=Hello'),
    '/share?url=https%3A%2F%2Fexample.com%2Fpost&title=Hello'
  );
  assert.equal(hrefFromUrl('digby://share?handoff=abc123'), '/share?handoff=abc123');
  assert.equal(hrefFromUrl('digby://intent/abcdefgh1234'), '/intent/abcdefgh1234');
  assert.equal(hrefFromUrl('digby://settings'), '/settings');
  assert.equal(hrefFromUrl('digby://settings/notifications'), '/notification-settings');
  assert.equal(hrefFromUrl('digby://settings/server'), '/server');
});

test('anything else is refused', () => {
  for (const bad of [
    'https://digby.ai/agent/x',
    'digby://agent/../../etc',
    'digby://agent/a%2Fb',
    `digby://agent/${AGENT}/approve`,
    'digby://confirmations/abc/confirm',
    'digby://inbox/approve',
    `digby://inbox?chat=${encodeURIComponent('../x')}`,
    'digby://chat/',
    'digby://share/approve',
    'digby://share/../../etc',
    'digby://settings/delete-account',
    'javascript:alert(1)',
    '',
  ]) {
    const href = hrefFromUrl(bad);
    if (bad.startsWith('digby://inbox?chat=')) assert.equal(href, '/inbox', bad);
    else assert.equal(href, null, bad);
  }
});

test('notification data → route (url first, then the M1 chatId, else the inbox)', () => {
  assert.equal(hrefFromNotificationData({ url: `digby://agent/${AGENT}?tab=findings`, kind: 'finding' }), `/agent/${AGENT}?tab=findings`);
  assert.equal(hrefFromNotificationData({ chatId: CHAT, kind: 'run_completed' }), `/chat/${CHAT}`);
  assert.equal(hrefFromNotificationData({ url: 'https://evil.example', chatId: CHAT }), `/chat/${CHAT}`);
  assert.equal(hrefFromNotificationData({ url: `digby://finding/${AGENT}`, kind: 'finding' }), `/finding/${AGENT}`);
  assert.equal(hrefFromNotificationData({ findingId: AGENT, kind: 'finding' }), `/finding/${AGENT}`);
  assert.equal(hrefFromNotificationData({ agentId: AGENT }), `/agent/${AGENT}`);
  assert.equal(hrefFromNotificationData(null), '/inbox');
  assert.equal(hrefFromNotificationData({ chatId: '../../x' }), '/inbox');
});

test('agentUrl round-trips', () => {
  assert.equal(hrefFromUrl(agentUrl(AGENT)), `/agent/${AGENT}`);
  assert.equal(hrefFromUrl(agentUrl(AGENT, 'findings')), `/agent/${AGENT}?tab=findings`);
});
