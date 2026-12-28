/// <reference types="node" />
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DigbyApiClient,
  parseSelfImprovementReviews,
  rollbackSkillRevision,
} from '@digby/api';
import { enCA } from './i18n/en-CA';
import { frCA } from './i18n/fr-CA';
import { formatMessage } from './i18n/translate';

const MOBILE_ROOT = path.resolve(import.meta.dirname, '..');

function readMobile(rel: string): string {
  return fs.readFileSync(path.join(MOBILE_ROOT, rel), 'utf8');
}

describe('Self-improvement reviews — mobile API, parser, i18n, and native pill pins', () => {
  it('parseSelfImprovementReviews keeps valid entries and ignores malformed rows', () => {
    assert.deepEqual(parseSelfImprovementReviews(null), []);
    assert.deepEqual(parseSelfImprovementReviews({ selfImprovementReviews: 'nope' }), []);

    const parsed = parseSelfImprovementReviews({
      selfImprovementReviews: [
        { id: '', at: '2026-12-20T00:00:00Z', actions: [{ kind: 'memory', label: 'x' }] },
        {
          id: 'rev-entry-1',
          at: '2026-12-20T12:00:00.000Z',
          actions: [
            { kind: 'unknown', label: 'ignored' },
            { kind: 'user_profile', label: 'User profile updated' },
            {
              kind: 'skill_patched',
              label: "Skill 'search-arbitrage' patched",
              skillName: 'search-arbitrage',
              skillId: 'sk_1',
              revId: 'rev_1',
              reason: 'Added launch checklist',
            },
          ],
        },
      ],
    });

    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].actions.length, 2);
    assert.equal(parsed[0].actions[1].revId, 'rev_1');
  });

  it('rollbackSkillRevision posts to /api/digby/skills/revisions/:revId/rollback', async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const client = new DigbyApiClient({
      baseUrl: 'https://example.test',
      fetch: async (input, init) => {
        calls.push({
          url: String(input),
          method: init?.method,
          body: typeof init?.body === 'string' ? init.body : undefined,
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: {
              restored: { id: 'sk_1' },
              preRollbackRevId: 'pre_1',
              rollbackRevId: 'rb_1',
            },
          }),
          text: async () => '',
        };
      },
    });
    client.setAccessToken('tok');

    const res = await rollbackSkillRevision(client, 'rev/123', 'undo');
    assert.equal(res.rollbackRevId, 'rb_1');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.equal(
      calls[0].url,
      'https://example.test/api/digby/skills/revisions/rev%2F123/rollback',
    );
    assert.deepEqual(JSON.parse(calls[0].body ?? '{}'), { mode: 'undo' });
  });

  it('formats en-CA and fr-CA review count plurals cleanly', () => {
    assert.equal(
      formatMessage(enCA.chat.selfImprovementCount, { count: 2 }, 'en-CA'),
      '2 self-improvement reviews',
    );
    assert.equal(
      formatMessage(frCA.chat.selfImprovementCount, { count: 2 }, 'fr-CA'),
      '2 révisions d’amélioration continue',
    );
  });

  it('SelfImprovementReviewsPill is 100% pure native and wired into FrontierMessageRow', () => {
    const pillSrc = readMobile('components/chat/SelfImprovementReviewsPill.tsx');
    assert.ok(!/react-native-webview|<WebView\b/.test(pillSrc), 'must be pure native (no WebView)');
    assert.match(pillSrc, /useTheme\(/);
    assert.match(pillSrc, /Lightbulb/);
    assert.match(pillSrc, /RotateCcw/);
    assert.match(pillSrc, /rollbackSkillRevision/);
    assert.match(pillSrc, /expo-haptics/);

    const rowSrc = readMobile('components/FrontierMessageRow.tsx');
    assert.match(rowSrc, /SelfImprovementReviewsPill/);
    assert.match(rowSrc, /parseSelfImprovementReviews/);
  });
});
