/// <reference types="node" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_DYNAMIC_SHORTCUTS, parsePinned, shortcutsForPinned, togglePinned } from './pinned-agents';

test('pins parse defensively and toggle', () => {
  assert.deepEqual(parsePinned('["a","b","a",3,"../x"]'), ['a', 'b']);
  assert.deepEqual(parsePinned('nope'), []);
  assert.deepEqual(togglePinned(['a'], 'b'), ['a', 'b']);
  assert.deepEqual(togglePinned(['a', 'b'], 'a'), ['b']);
});

test('shortcuts: pinned agents that still exist, capped, opening the agent', () => {
  const agents = [
    { id: 'a', name: 'Inbox', emoji: '📬' },
    { id: 'b', name: 'Calendar', emoji: null },
    { id: 'c', name: 'Research' },
    { id: 'd', name: 'Travel' },
  ];
  const items = shortcutsForPinned(['gone', 'b', 'a', 'c', 'd'], agents);
  assert.equal(items.length, MAX_DYNAMIC_SHORTCUTS);
  assert.deepEqual(items[0], { id: 'agent-b', shortLabel: 'Calendar', longLabel: 'Calendar', url: 'digby://agent/b' });
  assert.equal(items[1].shortLabel, '📬 Inbox');
});
