/**
 * Owner gap audit #2 (2026-11-18) — the custom-agent-role loader.
 * `.digby/agents/*.md` files with a frontmatter block become delegate-able
 * worker roles. A malformed file is SKIPPED with a reason — one bad file never
 * breaks the roster.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  parseAgentRoleFile, loadCustomAgentRoles, clearCustomAgentRolesCache, asRoleDef, customAgentDirs,
} from './roles-loader';

const VALID = `---
name: security-reviewer
description: Audits the diff for security issues.
tools: read,web-read
helperTier: true
maxSteps: 25
---
You are a security reviewer. Read the diff and report findings with severity.`;

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
  fs.mkdirSync(path.join(dir, '.digby', 'agents'), { recursive: true });
  clearCustomAgentRolesCache();
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  clearCustomAgentRolesCache();
});

describe('parseAgentRoleFile', () => {
  it('a valid file parses: name, prompt body, tools list, flags', () => {
    const r = parseAgentRoleFile(path.join(dir, 'security-reviewer.md'), VALID);
    expect(r.role).not.toBeNull();
    expect(r.role!).toMatchObject({
      role: 'security-reviewer',
      label: 'security-reviewer',
      purpose: 'Audits the diff for security issues.',
      tools: ['read', 'web-read'],
      writes: false,
      helperTier: true,
      maxSteps: 25,
    });
    expect(r.role!.prompt).toContain('You are a security reviewer');
    expect(r.role!.source).toContain('security-reviewer.md');
  });
  it('the filename is the fallback name when frontmatter omits it', () => {
    const r = parseAgentRoleFile(path.join(dir, 'perf-tuner.md'), '---\ndescription: tunes perf\n---\nTune it.');
    expect(r.role!.role).toBe('perf-tuner');
  });
  it('no frontmatter → skipped with a reason', () => {
    const r = parseAgentRoleFile(path.join(dir, 'x.md'), 'just prose, no frontmatter');
    if (r.role !== null) throw new Error('expected null');
    expect(r.reason).toContain('no frontmatter');
  });
  it('empty body → skipped (the body IS the prompt)', () => {
    const r = parseAgentRoleFile(path.join(dir, 'empty.md'), '---\nname: empty\n---\n');
    if (r.role !== null) throw new Error('expected null');
    expect(r.reason).toContain('empty body');
  });
  it('an invalid name (spaces, caps, too long) → skipped', () => {
    expect(parseAgentRoleFile(path.join(dir, 'bad.md'), '---\nname: Bad Name!\n---\nDo things.').role).toBeNull();
    expect(parseAgentRoleFile(path.join(dir, 'bad2.md'), `---\nname: ${'x'.repeat(80)}\n---\nDo things.`).role).toBeNull();
  });
  it('defaults: writes false, helperTier false, maxSteps 40 (bounded 200)', () => {
    const r = parseAgentRoleFile(path.join(dir, 'defaults.md'), '---\nname: defaults\n---\nDo things.');
    expect(r.role!.writes).toBe(false);
    expect(r.role!.helperTier).toBe(false);
    expect(r.role!.maxSteps).toBe(40);
    const big = parseAgentRoleFile(path.join(dir, 'big.md'), '---\nname: big\nmaxSteps: 9999\n---\nDo things.');
    expect(big.role!.maxSteps).toBe(200); // bounded
  });
  it('the prompt is bounded at 16k chars', () => {
    const r = parseAgentRoleFile(path.join(dir, 'long.md'), `---\nname: long\n---\n${'x'.repeat(20_000)}`);
    expect(r.role!.prompt.length).toBeLessThanOrEqual(16_000);
  });
});

describe('loadCustomAgentRoles', () => {
  it('loads every valid .md in .digby/agents, in filename order', () => {
    fs.writeFileSync(path.join(dir, '.digby', 'agents', 'b-second.md'), '---\nname: b-second\n---\nSecond.');
    fs.writeFileSync(path.join(dir, '.digby', 'agents', 'a-first.md'), '---\nname: a-first\n---\nFirst.');
    fs.writeFileSync(path.join(dir, '.digby', 'agents', 'notes.txt'), 'not markdown — ignored');
    const roles = loadCustomAgentRoles(dir);
    expect(roles.map((r) => r.role)).toEqual(['a-first', 'b-second']);
  });
  it('a malformed file is skipped, the rest still load', () => {
    fs.writeFileSync(path.join(dir, '.digby', 'agents', 'good.md'), '---\nname: good\n---\nGood.');
    fs.writeFileSync(path.join(dir, '.digby', 'agents', 'broken.md'), 'no frontmatter here');
    const roles = loadCustomAgentRoles(dir);
    expect(roles.map((r) => r.role)).toEqual(['good']);
  });
  it('a missing directory yields [] (never throws)', () => {
    expect(loadCustomAgentRoles(path.join(dir, 'nope'))).toEqual([]);
    expect(loadCustomAgentRoles(null)).toEqual([]);
    expect(loadCustomAgentRoles(undefined)).toEqual([]);
  });
  it('memoizes per directory set; clearCustomAgentRolesCache drops it', () => {
    fs.writeFileSync(path.join(dir, '.digby', 'agents', 'one.md'), '---\nname: one\n---\nOne.');
    expect(loadCustomAgentRoles(dir)).toHaveLength(1);
    fs.writeFileSync(path.join(dir, '.digby', 'agents', 'two.md'), '---\nname: two\n---\nTwo.');
    expect(loadCustomAgentRoles(dir)).toHaveLength(1); // cached
    clearCustomAgentRolesCache();
    expect(loadCustomAgentRoles(dir)).toHaveLength(2); // re-read
  });
  it('customAgentDirs names the worktree location only', () => {
    expect(customAgentDirs('/wt')).toEqual([path.join('/wt', '.digby', 'agents')]);
    expect(customAgentDirs(null)).toEqual([]);
  });
});

describe('asRoleDef — the adapter onto the delegate tool\'s RoleDef', () => {
  it('maps the fields 1:1', () => {
    const parsed = parseAgentRoleFile(path.join(dir, 'r.md'), VALID);
    const rd = asRoleDef(parsed.role!);
    expect(rd).toMatchObject({ role: 'security-reviewer', label: 'security-reviewer', writes: false, helperTier: true, maxSteps: 25 });
    expect(rd.prompt).toContain('security reviewer');
  });
});
