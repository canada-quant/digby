/**
 * G19 (Wave 3A) — iMessage group chat `chat_guid` AppleScript send support,
 * injection defense, 1-to-1 buddy preservation, and agent-side group allowlist
 * filtering.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const sender = require(join(here, '..', 'dist', 'sender.js'));
const inbound = require(join(here, '..', 'dist', 'inbound.js'));
const config = require(join(here, '..', 'dist', 'config.js'));
const src = (f) => readFileSync(join(here, '..', 'src', f), 'utf8');

test('escapeAppleScriptString neutralizes quotes, backslashes, and control characters', () => {
  assert.equal(
    sender.escapeAppleScriptString('chat1" & (do shell script "id")'),
    'chat1\\" & (do shell script \\"id\\")',
  );
  assert.equal(sender.escapeAppleScriptString('a\\b"c\r\nd\0e'), 'a\\\\b\\"cde');
});

test('validateChatGuid accepts valid Messages.app chat.guid formats and rejects injection attempts', () => {
  for (const good of [
    'iMessage;+;chat123456789012345678',
    'SMS;+;chat998877',
    'any;+;chat_family-trip.2026',
    'iMessage;-;+15551234567',
    'iMessage;-;friend@example.com',
  ]) {
    assert.equal(sender.validateChatGuid(good), good);
  }

  for (const bad of [
    '',
    '   ',
    'iMessage;+;chat1" & (do shell script "whoami") & "',
    'iMessage;+;chat1\ndo shell script "id"',
    'iMessage;+;chat1\\"',
    "iMessage;+;chat1' or '1'='1",
    'iMessage;+;chat with spaces',
    'iMessage;+;chat$(id)',
    'iMessage;+;chat`id`',
    'a'.repeat(201),
  ]) {
    assert.throws(() => sender.validateChatGuid(bad), /Invalid chatGuid/);
  }
});

test('buildGroupSendScript targets chat id "<chatGuid>" and passes message text via argv only', () => {
  const guid = 'iMessage;+;chat123456789012345678';
  const script = sender.buildGroupSendScript(guid);
  assert.match(script, /on run argv/);
  assert.match(script, /set targetText to item 1 of argv/);
  assert.match(script, /tell application "Messages"/);
  assert.ok(script.includes(`set targetChat to chat id "${guid}"`));
  assert.match(script, /send targetText to targetChat/);
  assert.ok(!script.includes('participant targetBuddy'), 'group send must not target a 1-to-1 buddy');
});

test('sendMessage with chatGuid invokes osascript with group chat id script and argv text', async () => {
  const calls = [];
  const fakeExec = (file, args, opts, cb) => {
    calls.push({ file, args, opts });
    cb(null, '', '');
  };
  const guid = 'iMessage;+;chat777888999';
  const text = 'Hi everyone! "quoted" & $(not-shell)';
  const res = await sender.sendMessage('', text, { chatGuid: guid }, fakeExec);
  assert.deepEqual(res, { sent: true, to: guid, chatGuid: guid });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'osascript');
  assert.equal(calls[0].args[0], '-e');
  assert.ok(calls[0].args[1].includes(`chat id "${guid}"`));
  assert.ok(!calls[0].args[1].includes(text), 'message text must travel via argv, never interpolated into script');
  assert.equal(calls[0].args[2], text);
});

test('sendMessage rejects malicious chatGuid BEFORE invoking osascript', async () => {
  let called = false;
  const fakeExec = (_file, _args, _opts, cb) => {
    called = true;
    cb(null, '', '');
  };
  await assert.rejects(
    () => sender.sendMessage('', 'hello', { chatGuid: 'iMessage;+;chat1" & (do shell script "id")' }, fakeExec),
    /Invalid chatGuid/,
  );
  assert.equal(called, false, 'osascript must never execute on an invalid chatGuid');
});

test('sendMessage without chatGuid preserves 100% existing 1-to-1 buddy send behavior', async () => {
  const calls = [];
  const fakeExec = (file, args, opts, cb) => {
    calls.push({ file, args, opts });
    cb(null, '', '');
  };
  const res = await sender.sendMessage('+15551234567', 'On my way!', undefined, fakeExec);
  assert.deepEqual(res, { sent: true, to: '+15551234567' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'osascript');
  assert.equal(calls[0].args[0], '-e');
  assert.match(calls[0].args[1], /participant targetBuddy of theService/);
  assert.ok(!calls[0].args[1].includes('chat id "'));
  assert.equal(calls[0].args[2], '+15551234567');
  assert.equal(calls[0].args[3], 'On my way!');
});

test('inbound forwarder respects explicit allowedGroups list when provided', () => {
  const rows = [
    { rowId: 1, guid: 'G1', handle: '+15551234567', text: 'DM', date: null, chatGuid: 'iMessage;-;+15551234567', isGroup: false },
    { rowId: 2, guid: 'G2', handle: '+15551234567', text: 'Hey Digby', date: null, chatGuid: 'iMessage;+;chatAllowed', isGroup: true },
    { rowId: 3, guid: 'G3', handle: '+15551234567', text: 'Hey Digby', date: null, chatGuid: 'iMessage;+;chatOther', isGroup: true },
  ];
  const cfg = inbound.parseInboundConfig({
    enabled: true,
    allowlist: ['+15551234567'],
    allowGroups: true,
    allowedGroups: ['iMessage;+;chatAllowed'],
    pollSeconds: 10,
  });
  assert.deepEqual(cfg.allowedGroups, ['iMessage;+;chatAllowed']);
  assert.deepEqual(inbound.selectForwardable(rows, cfg).map((r) => r.rowId), [1, 2]);
  assert.deepEqual(inbound.selectForwardable(rows, { ...cfg, allowedGroups: [] }).map((r) => r.rowId), [1]);
});

test('wiring pin: index.ts passes params.chatGuid to sendMessage and version stays 0.9.47', () => {
  const indexSrc = src('index.ts');
  assert.match(indexSrc, /case 'send_message':/);
  assert.match(indexSrc, /params\.chatGuid/);
  assert.match(indexSrc, /sendMessage\(String\(params\.to \|\| ''\), String\(params\.text \|\| ''\), chatGuid \? \{ chatGuid \} : undefined\)/);
  assert.equal(config.AGENT_VERSION, '0.9.47');
});
