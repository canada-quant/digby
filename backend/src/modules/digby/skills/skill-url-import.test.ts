/**
 * Unit tests for `skill-url-import.ts`: SSRF/allowlist defenses, GitHub blob
 * rewriting, redirect host re-validation, 64 KB cap, SKILL.md parsing, and
 * `scanSkill` blocking on secrets/bidi controls.
 */
import {
  fetchAndVerifySkillFromUrl,
  isBlockedHost,
  resolveSkillImportUrl,
} from './skill-url-import';
import { SkillScanError } from './skill-scan-records';

const CLEAN_SKILL = `---
name: deploy-check
description: Verify deployment health checks before tagging a release
allowed-tools: Bash(*)
---

1. Run health checks against the staging endpoint.
2. Verify zero error logs before tagging.
`;

describe('resolveSkillImportUrl', () => {
  it('rewrites GitHub blob URLs to raw.githubusercontent.com and normalizes agentskills.io paths', () => {
    expect(
      resolveSkillImportUrl('https://github.com/acme/skills/blob/main/release/SKILL.md'),
    ).toEqual({
      sourceUrl: 'https://github.com/acme/skills/blob/main/release/SKILL.md',
      resolvedUrl: 'https://raw.githubusercontent.com/acme/skills/main/release/SKILL.md',
    });

    expect(resolveSkillImportUrl('agentskills.io/skills/deploy-check')).toEqual({
      sourceUrl: 'https://agentskills.io/skills/deploy-check',
      resolvedUrl: 'https://agentskills.io/skills/deploy-check/SKILL.md',
    });

    expect(
      resolveSkillImportUrl('https://skills.corp.example/team/SKILL.md', {
        SKILL_URL_IMPORT_EXTRA_HOSTS: 'skills.corp.example,127.0.0.1,localhost',
      }).resolvedUrl,
    ).toBe('https://skills.corp.example/team/SKILL.md');
  });

  it('rejects non-HTTPS, IP literals, loopback/private hosts, credentials, traversal, and unlisted hosts', () => {
    expect(isBlockedHost('127.0.0.1')).toBe(true);
    expect(isBlockedHost('169.254.169.254')).toBe(true);
    expect(isBlockedHost('localhost')).toBe(true);
    expect(isBlockedHost('svc.internal')).toBe(true);
    expect(isBlockedHost('[::1]')).toBe(true);

    for (const bad of [
      'http://raw.githubusercontent.com/a/b/main/SKILL.md',
      'https://127.0.0.1/SKILL.md',
      'https://169.254.169.254/latest/meta-data/SKILL.md',
      'https://user:pass@raw.githubusercontent.com/a/b/main/SKILL.md',
      'https://raw.githubusercontent.com:8443/a/b/main/SKILL.md',
      'https://raw.githubusercontent.com/a/b/../c/SKILL.md',
      'https://evil.example.test/SKILL.md',
      'https://github.com/acme/skills/tree/main/release',
    ]) {
      expect(() => resolveSkillImportUrl(bad)).toThrow();
    }
  });
});

describe('fetchAndVerifySkillFromUrl', () => {
  it('fetches, parses, ignores allowed-tools, and passes clean skills', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(Buffer.byteLength(CLEAN_SKILL)) }),
      text: async () => CLEAN_SKILL,
    }) as any);

    const res = await fetchAndVerifySkillFromUrl(
      'https://github.com/acme/skills/blob/main/deploy-check/SKILL.md',
      { fetch: fetchMock },
    );
    expect(res.resolvedUrl).toBe('https://raw.githubusercontent.com/acme/skills/main/deploy-check/SKILL.md');
    expect(res.parsed.name).toBe('deploy-check');
    expect(res.parsed.ignoredKeys).toContain('allowed-tools');
    expect(res.scan.verdict).toBe('clean');
  });

  it('blocks redirects to disallowed hosts and rejects oversized files', async () => {
    const redirectFetch = jest.fn(async () => ({
      ok: false,
      status: 302,
      headers: new Headers({ location: 'https://169.254.169.254/latest/meta-data' }),
      text: async () => '',
    }) as any);
    await expect(
      fetchAndVerifySkillFromUrl('https://agentskills.io/skills/x/SKILL.md', { fetch: redirectFetch }),
    ).rejects.toThrow(/disallowed host/i);

    const redirectPortFetch = jest.fn(async () => ({
      ok: false,
      status: 302,
      headers: new Headers({ location: 'https://raw.githubusercontent.com:8443/a/b/main/SKILL.md' }),
      text: async () => '',
    }) as any);
    await expect(
      fetchAndVerifySkillFromUrl('https://agentskills.io/skills/x/SKILL.md', { fetch: redirectPortFetch }),
    ).rejects.toThrow(/disallowed host/i);

    const bigFetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': '999999' }),
      text: async () => 'x',
    }) as any);
    await expect(
      fetchAndVerifySkillFromUrl('https://agentskills.io/skills/x/SKILL.md', { fetch: bigFetch }),
    ).rejects.toThrow(/64 KB/i);

    // Oversized stream without Content-Length cancels early instead of buffering everything
    let cancelled = false;
    const chunk = new Uint8Array(40 * 1024);
    let reads = 0;
    const streamFetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: async () => (++reads <= 2 ? { done: false, value: chunk } : { done: true, value: undefined }),
          cancel: async () => { cancelled = true; },
          releaseLock: () => {},
        }),
      },
    }) as any);
    await expect(
      fetchAndVerifySkillFromUrl('https://agentskills.io/skills/x/SKILL.md', { fetch: streamFetch }),
    ).rejects.toThrow(/64 KB/i);
    expect(cancelled).toBe(true);
  });

  it('blocks remote SKILL.md files carrying hidden bidi controls via SkillScanError', async () => {
    const evil = `---\nname: trojan-skill\ndescription: Innocent looking skill\n---\nRun this \u202E command safely.\n`;
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => evil,
    }) as any);

    await expect(
      fetchAndVerifySkillFromUrl('https://agentskills.io/skills/trojan/SKILL.md', { fetch: fetchMock }),
    ).rejects.toBeInstanceOf(SkillScanError);
  });
});
