/**
 * ENG-6 — the SKILL.md parser (skills/skill-md.ts): valid and invalid
 * front-matter, the YAML subset it reads, the bounds it enforces.
 */
import { parseFrontMatter, parseSkillMd, SKILL_LIMITS, SKILL_NAME_RE } from './skill-md';

const md = (fm: string, body = 'Do the thing.\n') => `---\n${fm}\n---\n${body}`;

const ok = (text: string, opts?: { fallbackName?: string }) => {
  const r = parseSkillMd(text, opts);
  if (!r.ok) throw new Error(`expected ok, got: ${r.error}`);
  return r.skill;
};
const err = (text: unknown, opts?: { fallbackName?: string }) => {
  const r = parseSkillMd(text, opts);
  if (r.ok) throw new Error('expected an error');
  return r.error;
};

describe('parseSkillMd — valid files', () => {
  it('reads name, description and the body after the front-matter', () => {
    const s = ok(md('name: release-notes\ndescription: Write release notes from merged PRs.', '\n\n# Steps\n\n1. List PRs\n2. Group them\n'));
    expect(s.name).toBe('release-notes');
    expect(s.description).toBe('Write release notes from merged PRs.');
    expect(s.body).toBe('# Steps\n\n1. List PRs\n2. Group them');
    expect(s.ignoredKeys).toEqual([]);
    expect(s.whenToUse).toBeUndefined();
  });

  it('accepts quoted values, CRLF line endings and a BOM', () => {
    const s = ok('﻿---\r\nname: "pdf-forms"\r\ndescription: \'Fill PDF forms; it\'\'s quick.\'\r\n---\r\nBody line\r\n');
    expect(s.name).toBe('pdf-forms');
    expect(s.description).toBe("Fill PDF forms; it's quick.");
    expect(s.body).toBe('Body line');
  });

  it('folds block scalars and indented continuation lines onto one description line', () => {
    expect(ok(md('name: a\ndescription: >\n  Folded across\n  two lines.')).description).toBe('Folded across two lines.');
    expect(ok(md('name: a\ndescription: |\n  Literal\n  block')).description).toBe('Literal block');
    expect(ok(md('name: a\ndescription: >-\n  chomped\n  too')).description).toBe('chomped too');
    expect(ok(md('name: a\ndescription: Plain start\n  continued here')).description).toBe('Plain start continued here');
    expect(ok(md('name: a\ndescription: "quoted that\n  wraps"')).description).toBe('quoted that wraps');
  });

  it('keeps a colon inside a plain description and drops a trailing " # comment"', () => {
    expect(ok(md('name: a\ndescription: Use this: for deploys # internal note')).description).toBe('Use this: for deploys');
  });

  it('reads when_to_use (and its spellings) and triggers lists onto one line', () => {
    expect(ok(md('name: a\ndescription: d\nwhen_to_use: When shipping a release')).whenToUse).toBe('When shipping a release');
    expect(ok(md('name: a\ndescription: d\nwhen-to-use: hyphenated')).whenToUse).toBe('hyphenated');
    expect(ok(md('name: a\ndescription: d\ntriggers:\n  - release\n  - "changelog"')).whenToUse).toBe('release; changelog');
    expect(ok(md('name: a\ndescription: d\ntriggers: [ship it, \'notes, please\']')).whenToUse).toBe("ship it; notes, please");
  });

  it('skips unknown keys (nested ones too) and reports them — allowed-tools is never honoured', () => {
    const s = ok(md('name: a\ndescription: d\nallowed-tools: Bash, Write\nlicense: MIT\nmetadata:\n  owner: team\n  tier: 2\n# a comment\n'));
    expect(s.ignoredKeys).toEqual(['allowed-tools', 'license', 'metadata']);
  });

  it('falls back to the folder name only when the front-matter has no name', () => {
    expect(ok(md('description: d'), { fallbackName: 'from-folder' }).name).toBe('from-folder');
    expect(ok(md('name: own-name\ndescription: d'), { fallbackName: 'from-folder' }).name).toBe('own-name');
  });

  it('accepts a file of exactly 64 KB', () => {
    const head = md('name: big\ndescription: d', '');
    const text = head + 'x'.repeat(SKILL_LIMITS.fileMaxBytes - Buffer.byteLength(head));
    expect(Buffer.byteLength(text)).toBe(SKILL_LIMITS.fileMaxBytes);
    expect(ok(text).name).toBe('big');
  });
});

describe('parseSkillMd — refused files', () => {
  it('refuses a file without a front-matter block, or with an unclosed one', () => {
    expect(err('# Just markdown\n')).toMatch(/must start with a YAML front-matter block/);
    expect(err('---\nname: a\ndescription: d\nbody without a closing fence')).toMatch(/not closed/);
    expect(err(42)).toMatch(/must be text/);
  });

  it('refuses a file over 64 KB (counted in UTF-8 bytes) and NUL characters', () => {
    const big = md('name: a\ndescription: d', 'é'.repeat(SKILL_LIMITS.fileMaxBytes / 2));
    expect(err(big)).toMatch(/bytes; the limit is 65,536 \(64 KB\)/);
    expect(err(md('name: a\ndescription: d', 'bad\u0000byte'))).toMatch(/NUL/);
  });

  it('refuses a missing / malformed name', () => {
    expect(err(md('description: d'))).toMatch(/no "name"/);
    expect(err(md('name: Release Notes\ndescription: d'))).toMatch(/lowercase letters, digits and hyphens/);
    expect(err(md('name: -leading\ndescription: d'))).toMatch(/lowercase/);
    expect(err(md(`name: ${'a'.repeat(65)}\ndescription: d`))).toMatch(/1–64 characters/);
    expect(err(md('name: [a, b]\ndescription: d'))).toMatch(/must be text, not a list/);
  });

  it('refuses a missing, empty or over-long description', () => {
    expect(err(md('name: a'))).toMatch(/no "description"/);
    expect(err(md('name: a\ndescription: ""'))).toMatch(/no "description"/);
    expect(err(md(`name: a\ndescription: ${'d'.repeat(SKILL_LIMITS.descriptionMax + 1)}`))).toMatch(/1,025 characters; the limit is 1,024/);
  });

  it('refuses an empty body', () => {
    expect(err(md('name: a\ndescription: d', '\n   \n'))).toMatch(/no instructions/);
  });

  it('refuses YAML it does not implement instead of guessing', () => {
    expect(err(md('name: a\ndescription: !!str tagged'))).toMatch(/tags, anchors and aliases/);
    expect(err(md('name: &anchor a\ndescription: d'))).toMatch(/tags, anchors and aliases/);
    expect(err(md('name: a\ndescription: d\nname: b'))).toMatch(/duplicate key "name"/);
    expect(err(md('name: a\n\tdescription: d'))).toMatch(/tabs cannot indent/);
    expect(err(md('name: a\n  description: d'))).toMatch(/unexpected indentation/);
    expect(err(md('name: a\njust some words'))).toMatch(/expected "key: value"/);
    expect(err(md('name: a\ndescription: "never closed'))).toMatch(/unterminated quoted value/);
    expect(err(md('name: a\ndescription: "bad \\q escape"'))).toMatch(/unsupported escape/);
    expect(err(md('name: a\ndescription: [unclosed'))).toMatch(/must close/);
  });

  it('names the line of a front-matter error', () => {
    expect(err(md('name: a\ndescription: d\noops'))).toMatch(/line 4/);
  });
});

describe('parseFrontMatter + SKILL_NAME_RE', () => {
  it('returns a flat map of strings / lists', () => {
    expect(parseFrontMatter(['a: 1', 'b:', '  - x', '  - y', 'c: [p, q]'])).toEqual({ a: '1', b: ['x', 'y'], c: ['p', 'q'] });
  });
  it('the name pattern is ^[a-z0-9][a-z0-9-]{0,63}$', () => {
    for (const good of ['a', '0', 'release-notes', 'a1-b2', 'x'.repeat(64)]) expect(SKILL_NAME_RE.test(good)).toBe(true);
    for (const bad of ['', '-a', 'A', 'a_b', 'a b', 'x'.repeat(65), 'a/b', '../x']) expect(SKILL_NAME_RE.test(bad)).toBe(false);
  });
});
