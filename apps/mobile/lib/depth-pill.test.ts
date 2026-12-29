import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMobileHowRows,
  isDeeperFindingsMeta,
  isResearchMeta,
  parseEscalateChip,
  parseFollowUps,
  pillFromMeta,
  reduceCheckState,
} from './depth-pill';

describe('depth-pill', () => {
  it('reduces check_state without regressing updated to checked or consulted on same revision', () => {
    const s1 = reduceCheckState(undefined, { state: 'checking' });
    assert.deepEqual(s1, { state: 'checking' });
    const s2 = reduceCheckState(s1, { state: 'updated', changed: ['Updated price'], revisionId: 'r1' });
    assert.deepEqual(s2, { state: 'updated', changed: ['Updated price'], revisionId: 'r1' });
    const s3 = reduceCheckState(s2, { state: 'checked', revisionId: 'r1' });
    assert.deepEqual(s3, s2);
    const s4 = reduceCheckState(s2, { state: 'consulted', revisionId: 'r1' });
    assert.deepEqual(s4, s2);
  });

  it('derives pill states including consulted from persisted metadata', () => {
    assert.deepEqual(pillFromMeta({ depth: { plan: { lane: 'quick' } } }), { kind: 'quick' });
    assert.deepEqual(pillFromMeta({ crossCheck: { outcome: 'unchanged' } }), { kind: 'checked' });
    assert.deepEqual(pillFromMeta({ check: { state: 'consulted' } }), { kind: 'consulted' });
    assert.equal(pillFromMeta({ check: { state: 'skipped' } }), null);
  });

  it('builds dynamic checker_1..N / Researcher 1..N rows and hides vendor model IDs from non-admins', () => {
    const meta = {
      kind: 'deeper_findings',
      mode: 'deep_research',
      models: {
        digby: { modelUsed: 'kimi-k3', time: 18000, webSearchUsed: true },
        checker_1: { modelUsed: 'deepseek-flash', time: 12000, toolCalls: [{ name: 'search_engine' }] },
        checker_2: { modelUsed: 'glm-5.3', time: 14500, webSearchUsed: true },
      },
      modelLabels: {
        digby: 'Digby (Kimi)',
        checker_1: 'Researcher 1',
        checker_2: 'Researcher 2',
      },
    };
    assert.equal(isDeeperFindingsMeta(meta), true);
    assert.equal(isResearchMeta(meta, null), true);

    const userRows = buildMobileHowRows(meta, null, { showModels: false });
    assert.equal(userRows.length, 3);
    assert.equal(userRows[0].name, 'Digby');
    assert.equal(userRows[0].model, undefined);
    assert.equal(userRows[1].name, 'Researcher 1');
    assert.equal(userRows[1].role, 'researched independently');
    assert.equal(userRows[1].model, undefined);
    assert.equal(userRows[2].name, 'Researcher 2');

    const adminRows = buildMobileHowRows(meta, null, { showModels: true });
    assert.equal(adminRows[0].model, 'kimi-k3 · web search');
    assert.equal(adminRows[1].model, 'deepseek-flash · web search');
  });

  it('extracts escalate chip and follow-up suggestions safely', () => {
    const chip = parseEscalateChip([{ kind: 'escalate', label: 'Dig deeper', escalationOf: 'msg-1', nextRung: 'research' }]);
    assert.equal(chip?.escalationOf, 'msg-1');
    assert.equal(chip?.nextRung, 'research');
    assert.deepEqual(parseFollowUps(['One', '', 'Two', 'Three', 'Four', 'Five']), ['One', 'Two', 'Three', 'Four']);
  });
});
