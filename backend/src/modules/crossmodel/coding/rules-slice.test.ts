/**
 * Regression pins for rules-file injection honesty.
 *
 * The class, stated once: `buildAgentGuide` sliced every `.digby/rules/*.md`
 * file with a bare `body.slice(0, 6000)`. The cut was invisible, unrecoverable
 * and unnamed, so a lane needing two more lines simply deleted other lanes'
 * prose — the only cap-compliant move available. These pins make that move
 * unnecessary (protected blocks are kept whole, overflow is named with a read
 * path) and make the deletion SHAPE detectable deterministically.
 */
// The REAL ./agent module is exercised end-to-end below, so it needs the
// repo-standard stand-ins (agent-offload-honesty.test.ts precedent) — importing
// it bare pulls in env validation, which process.exit(1)s under jest.
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(), get: jest.fn(), del: jest.fn(), publish: jest.fn() },
}));
jest.mock('../github/github-mcp', () => ({
  searchCode: jest.fn(), listIssues: jest.fn(), getIssue: jest.fn(), listPullRequests: jest.fn(),
}));
jest.mock('../google/google-mcp', () => ({
  resolveGoogleAccount: jest.fn(), getGmailMessages: jest.fn(), getGmailMessage: jest.fn(),
  getGmailAttachment: jest.fn(), getCalendarEvents: jest.fn(), listDriveFiles: jest.fn(),
  getDocContent: jest.fn(), getSheetData: jest.fn(),
}));
jest.mock('../slack/slack-mcp', () => ({
  searchMessages: jest.fn(), listChannels: jest.fn(), getChannelHistory: jest.fn(),
}));
jest.mock('../asana/asana-mcp', () => ({
  searchTasks: jest.fn(), listMyTasks: jest.fn(), listProjects: jest.fn(),
}));
jest.mock('../x/x-mcp', () => ({ search: jest.fn(), getUserProfile: jest.fn(), getTrends: jest.fn() }));
jest.mock('../xero/xero-mcp', () => ({
  getOrganisation: jest.fn(), getContacts: jest.fn(), getInvoices: jest.fn(),
}));
jest.mock('../plaid/plaid-mcp', () => ({
  getAccounts: jest.fn(), getBalances: jest.fn(), getTransactions: jest.fn(),
}));
jest.mock('../imessage/imessage.service', () => ({ getPrimaryAgent: jest.fn(), isOnline: jest.fn() }));
jest.mock('../imessage/agent-link', () => ({ agentBroker: { dispatch: jest.fn() } }));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  recordRunSpend: jest.fn(),
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike' },
}));
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async () => null),
  storePut: jest.fn(async () => {}),
}));
jest.mock('./container.service', () => ({
  __esModule: true,
  ensureSessionContainer: jest.fn(async () => false),
  execInContainer: jest.fn(),
  isContainerMode: jest.fn(() => false),
}));

import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RULES_INJECT_CHARS,
  inventoryRulesBlocks,
  isProtectedBlock,
  sliceRulesForInjection,
  findProtectedRemovals,
} from './rules-slice';

/** A trimmed-down state file: an ordinary status block, a corrections block,
 *  a sealed-host block, a watches block and a NEXT QUEUE. */
const STATE_DOC = `# Operator state (2026-01-01T00:00Z)

## DEPLOY — WAVE 3 LIVE
Ordinary prose that may be trimmed.
More ordinary prose.

## CORRECTIONS
· **An APPEND buries blocks like a rewrite** (the rules window slices 6000 chars).
· **NEVER rebuild from a stale snapshot** — a lane may have landed a retraction.

## BOX C / SEALED HOST
**SEALED \`host-c\` / 192.0.2.10 — ZERO CONTACT.**

## WATCHES (durable)
- **The backend port is COLOR-DEPENDENT** — blue=4001, green=4002.

## NEXT QUEUE
1. Next thing.
`;

describe('rules-slice — protected core', () => {
  it('pins the injection window at 6,000 chars (unchanged from the slice it replaces)', () => {
    expect(RULES_INJECT_CHARS).toBe(6_000);
  });

  it('flags safety/retraction blocks as protected, ordinary status blocks as not', () => {
    expect(isProtectedBlock('## CORRECTIONS', 'text')).toBe(true);
    expect(isProtectedBlock('## WATCHES (durable)', 'text')).toBe(true);
    expect(isProtectedBlock('## GAPS', 'text')).toBe(true);
    expect(isProtectedBlock('## BOX C / SEALED HOST', 'text')).toBe(true);
    expect(isProtectedBlock('## DEPLOY — WAVE 3 LIVE', 'Plain ordinary prose.')).toBe(false);
  });

  it('promotes a plain block whose BODY carries a never/hold/retraction signal', () => {
    // The heading says nothing; the content is still load-bearing — an
    // instruction buried under an innocuous heading.
    expect(isProtectedBlock('## MISC', 'never run the old deploy again')).toBe(true);
    expect(isProtectedBlock('## MISC', 'ZERO CONTACT with the sealed box')).toBe(true);
    expect(isProtectedBlock('## MISC', 'a lane may have landed a retraction')).toBe(true);
  });

  it('inventories every ## block plus the preamble', () => {
    const blocks = inventoryRulesBlocks(STATE_DOC);
    expect(blocks[0].heading).toBe(''); // preamble, always protected
    expect(blocks[0].protected).toBe(true);
    expect(blocks.map((b) => b.heading.replace(/^#+\s*/, '').split(' — ')[0]))
      .toEqual(['', 'DEPLOY', 'CORRECTIONS', 'BOX C / SEALED HOST', 'WATCHES (durable)', 'NEXT QUEUE']);
  });

  it('a ### subsection belongs to its ## parent (protecting the parent protects it)', () => {
    const doc = `# S\n\n## CORRECTIONS\nline\n### Sub-note\nplain prose\n\n## NEXT\n1. x\n`;
    const blocks = inventoryRulesBlocks(doc);
    expect(blocks.map((b) => b.heading)).toEqual(['', '## CORRECTIONS', '## NEXT']);
    expect(blocks[1].text).toContain('### Sub-note');
    expect(blocks[1].protected).toBe(true);
  });
});

describe('rules-slice — under-cap files are byte-identical to the old slice', () => {
  it('a file at or under the window is injected whole with applied:false', () => {
    const r = sliceRulesForInjection(STATE_DOC);
    expect(r.text).toBe(STATE_DOC);
    expect(r.applied).toBe(false);
    expect(r.omittedBlocks).toEqual([]);
  });

  it('a file EXACTLY at the budget is still whole (the old slice was a no-op there)', () => {
    const exact = 'x'.repeat(RULES_INJECT_CHARS);
    const r = sliceRulesForInjection(exact);
    expect(r.text).toBe(exact);
    expect(r.applied).toBe(false);
  });
});

describe('rules-slice — overflow is visible AND followable (never silent)', () => {
  /** Pad an ordinary block until the document is comfortably over the window. */
  const overCap = (): string => {
    const filler = 'Ordinary status prose that a reader can afford to defer. '.repeat(120);
    return STATE_DOC.replace('Ordinary prose that may be trimmed.\nMore ordinary prose.', filler);
  };

  it('an over-cap file gets a [RULES OVERFLOW] marker naming counts and a real read path', () => {
    const r = sliceRulesForInjection(overCap(), { file: '00-current-state.md' });
    expect(r.applied).toBe(true);
    expect(r.text).toContain('[RULES OVERFLOW:');
    // The pointer must be an actionable call, not a shrug: the file is in the
    // worktree, so the omitted text is one read_file away.
    expect(r.text).toContain('read_file(".digby/rules/00-current-state.md")');
    expect(r.text).toContain('DO NOT delete content to fit');
    expect(r.omittedBlocks.length).toBeGreaterThan(0);
    expect(r.omittedChars).toBeGreaterThan(0);
  });

  it('EVERY protected block survives even when the padding block is dropped', () => {
    const r = sliceRulesForInjection(overCap(), { file: '00-current-state.md' });
    // This is the whole fix: the cap yields, the safety content does not.
    expect(r.text).toContain('## CORRECTIONS');
    expect(r.text).toContain('NEVER rebuild from a stale snapshot');
    expect(r.text).toContain('ZERO CONTACT');
    expect(r.text).toContain('COLOR-DEPENDENT');
    // ...and the deferrable block is the one that gave up its space.
    expect(r.omittedBlocks.join(' ')).toContain('DEPLOY');
  });

  it('an over-cap result lands at or under the window whenever protected content allows it', () => {
    const r = sliceRulesForInjection(overCap(), { file: '00-current-state.md' });
    expect(r.protectedOverflow).toBe(false);
    expect(r.text.length).toBeLessThanOrEqual(RULES_INJECT_CHARS);
  });

  it('when protected content ALONE exceeds the window, safety wins and the marker says so', () => {
    // Correctness direction pinned: an over-cap prompt beats a lane that cannot
    // see its own incident holds.
    const protectedHeavy = `# State\n\n## CORRECTIONS\n${'NEVER do the dangerous thing. '.repeat(400)}\n\n## NEXT QUEUE\n1. later\n`;
    const r = sliceRulesForInjection(protectedHeavy, { file: 'state.md' });
    expect(r.protectedOverflow).toBe(true);
    expect(r.text).toContain('NEVER do the dangerous thing.');
    expect(r.text).toContain('safety outranks the cap');
  });

  it('an oversized ALL-protected file is never returned silently over the window', () => {
    const allProtected = `# State\n\n## CORRECTIONS\n${'NEVER do the dangerous thing. '.repeat(400)}\n`;
    const r = sliceRulesForInjection(allProtected, { file: 'state.md' });
    expect(r.applied).toBe(true);
    expect(r.protectedOverflow).toBe(true);
    expect(r.text.startsWith(allProtected)).toBe(true);
    expect(r.text).toContain('[RULES OVERFLOW:');
  });
});

describe('rules-slice — the hand-trim deletion shape is detected deterministically', () => {
  /** A state file and a cap-driven rewrite of it: phrasing changed and two
   *  load-bearing spans — `PER STEP` and `#1199` — disappeared from the whole
   *  document, while every other fact still stands somewhere. */
  const BASE = `# Operator state

## DEPLOY — WAVE 3 LIVE
#1201 \`a1b2c3d4\` (authRef) + #1202 \`e5f6a7b8\` (token in BOTH \`deploy.yml\` heredocs). Run
9000000001 PER STEP = REAL roll.
re-registered \`c0ffee12\` — do NOT.
\`192.0.2.10\` = TOMBSTONE. 5 ACTIVE zones = NO allowlist. Zero contact.

## CORRECTIONS
· **An APPEND buries blocks like a rewrite** (the rules window slices 6000 chars).
· **NEVER rebuild from a stale snapshot** — a lane may have landed a retraction (this
lane dropped #1199's "grant IS live" once); start from \`origin/main\`.

## BOX C / SEALED HOST
**SEALED \`host-c\` / 192.0.2.10 — ZERO CONTACT.**
`;

  const HEAD = `# Operator state

## DEPLOY — WAVE 3 LIVE
#1201 \`a1b2c3d4\` (authRef) + #1202 \`e5f6a7b8\` (token in BOTH \`deploy.yml\` heredocs); run
9000000001 REAL roll.
re-registered \`c0ffee12\` — do NOT.
\`192.0.2.10\` = TOMBSTONE. 5 ACTIVE zones = NO allowlist.

## CORRECTIONS
· **An APPEND buries blocks like a rewrite** (the rules window slices 6000 chars).
· **NEVER rebuild this file from a stale snapshot** — a lane may have landed a retraction;
start from \`origin/main\`.

## BOX C / SEALED HOST
**SEALED \`host-c\` / 192.0.2.10 — ZERO CONTACT.**
`;

  it('catches the lost `PER STEP` assertion', () => {
    const texts = findProtectedRemovals(BASE, HEAD).map((r) => r.text).join('\n');
    expect(texts).toContain('PER STEP');
  });

  it('catches the dropped #1199 retraction', () => {
    const texts = findProtectedRemovals(BASE, HEAD).map((r) => r.text).join('\n');
    expect(texts).toContain('#1199');
  });

  it('does NOT report a restatement whose fact still stands elsewhere', () => {
    // The deploy line's `Zero contact` was reworded away, but `ZERO CONTACT`
    // still stands in the SEALED block, so the FACT survived. Reporting it
    // would be crying wolf.
    const texts = findProtectedRemovals(BASE, HEAD).map((r) => r.text).join('\n');
    expect(texts).not.toContain('Zero contact');
    expect(HEAD).toContain('ZERO CONTACT'); // the fact really does survive
  });

  it('reports exactly the real casualties and nothing else', () => {
    const r = findProtectedRemovals(BASE, HEAD);
    expect(r).toHaveLength(2);
    expect(r.every((x) => x.kind === 'line')).toBe(true);
  });

  it('a DECLARED removal is allowed — the detector stops silent loss, not edits', () => {
    const declared = ['9000000001 PER STEP = REAL roll'];
    const removals = findProtectedRemovals(BASE, HEAD, declared);
    expect(removals.some((r) => /PER STEP/.test(r.text))).toBe(false);
    expect(removals.some((r) => /#1199/.test(r.text))).toBe(true);
  });

  it('a ONE-WORD declaration is not a scope', () => {
    // A bare word would suppress every removal in the file via bidirectional
    // substring matching. A declaration must NAME a line.
    expect(findProtectedRemovals(BASE, HEAD, ['never'])).toHaveLength(2);
    expect(findProtectedRemovals(BASE, HEAD, ['state'])).toHaveLength(2);
  });

  it('a pure APPEND is not an accusation', () => {
    expect(findProtectedRemovals(BASE, BASE + '\n## NEXT QUEUE\n1. something new\n')).toEqual([]);
  });

  it('a REFLOW that keeps every assertion is not an accusation', () => {
    // Legitimate re-wrapping must not be reported.
    const reflowed = BASE.replace(
      'lane dropped #1199\'s "grant IS live" once); start from `origin/main`.',
      'lane dropped #1199\'s "grant IS live"\n  once); start from `origin/main`.',
    );
    expect(reflowed).not.toBe(BASE);
    expect(findProtectedRemovals(BASE, reflowed)).toEqual([]);
  });

  it('removing an entire protected block by heading is caught', () => {
    const without = BASE.replace(/## CORRECTIONS\n[\s\S]*?(?=## BOX C)/, '');
    const removals = findProtectedRemovals(BASE, without);
    expect(removals.some((r) => r.kind === 'block' && r.text === 'CORRECTIONS')).toBe(true);
  });
});

describe('buildAgentGuide — the rules channel is honest end to end', () => {
  // The REAL ./agent module carries the whole coding-integration import chain;
  // its first dynamic import alone can exceed jest's 5 s default.
  jest.setTimeout(30_000);
  let dir: string;
  beforeEach(() => { dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'rules-honesty-')); });
  afterEach(() => { fsSync.rmSync(dir, { recursive: true, force: true }); });

  it('an over-cap rules file is injected with a visible overflow marker and a read path', async () => {
    const { buildAgentGuide } = await import('./agent');
    const rulesDir = path.join(dir, '.digby', 'rules');
    fsSync.mkdirSync(rulesDir, { recursive: true });
    const big = `# State\n\n## BULK\n${'filler prose. '.repeat(900)}\n\n## CORRECTIONS\nNEVER do the dangerous thing.\n`;
    fsSync.writeFileSync(path.join(rulesDir, '00-current-state.md'), big);

    const guide = await buildAgentGuide(dir);
    expect(guide).toContain('=== .digby/rules/00-current-state.md ===');
    expect(guide).toContain('[RULES OVERFLOW:');
    expect(guide).toContain('read_file(".digby/rules/00-current-state.md")');
    // The protected block sits PAST the old 6,000-char cut and is still there —
    // this is the property the fix adds (the bare slice dropped it silently).
    expect(big.indexOf('NEVER do the dangerous thing.')).toBeGreaterThan(RULES_INJECT_CHARS);
    expect(guide).toContain('NEVER do the dangerous thing.');
  });

  it('a rules file under the window is injected whole with NO marker (unchanged behaviour)', async () => {
    const { buildAgentGuide } = await import('./agent');
    const rulesDir = path.join(dir, '.digby', 'rules');
    fsSync.mkdirSync(rulesDir, { recursive: true });
    fsSync.writeFileSync(path.join(rulesDir, '00-current-state.md'), STATE_DOC);

    const guide = await buildAgentGuide(dir);
    expect(guide).toContain('COLOR-DEPENDENT');
    expect(guide).not.toContain('[RULES OVERFLOW:');
  });
});
