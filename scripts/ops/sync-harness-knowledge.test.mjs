import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  checkGuideBudgets,
  discoverHarnessSkills,
  pushSkillsToPlatform,
  syncRepoSkills,
} from './sync-harness-knowledge.mjs';

test('discoverHarnessSkills parses multiline YAML frontmatter, scrubs secrets, and syncs to .digby/skills', async () => {
  const fromDir = await fs.mkdtemp(path.join(os.tmpdir(), 'digby-sync-src-'));
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'digby-sync-repo-'));
  const fakeTok = ['sk', 'test', 'ABCDEFGHIJKLMNOPQRSTUV1234'].join('-');
  try {
    await fs.mkdir(path.join(fromDir, 'skills', 'ops-check'), { recursive: true });
    await fs.writeFile(
      path.join(fromDir, 'skills', 'ops-check', 'SKILL.md'),
      `---\nname: ops-check\ndescription: >-\n  Run production\n  health checks.\n---\n# Ops\nNever leak ${fakeTok}\n`,
    );
    await fs.mkdir(path.join(fromDir, '.agents', 'skills', 'open-spec'), { recursive: true });
    await fs.writeFile(
      path.join(fromDir, '.agents', 'skills', 'open-spec', 'SKILL.md'),
      '---\nname: open-spec\ndescription: Open standard skill.\n---\nFollow spec.\n',
    );

    const discovered = await discoverHarnessSkills(fromDir);
    assert.deepEqual(discovered.map((s) => s.name).sort(), ['open-spec', 'ops-check']);
    const ops = discovered.find((s) => s.name === 'ops-check');
    assert.equal(ops.description, 'Run production health checks.');
    assert.equal(ops.secretsScrubbed, 1);
    assert.ok(!ops.body.includes(fakeTok));

    const dry = await syncRepoSkills({ fromDir, repoDir, write: false });
    assert.equal(dry.every((r) => r.status === 'would-create'), true);

    const written = await syncRepoSkills({ fromDir, repoDir, include: ['ops-check'], write: true });
    assert.equal(written.length, 1);
    assert.equal(written[0].status, 'created');
    const disk = await fs.readFile(path.join(repoDir, '.digby', 'skills', 'ops-check', 'SKILL.md'), 'utf8');
    assert.ok(!disk.includes(fakeTok));

    const again = await syncRepoSkills({ fromDir, repoDir, include: ['ops-check'], write: true });
    assert.equal(again[0].status, 'unchanged');
  } finally {
    await fs.rm(fromDir, { recursive: true, force: true });
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});

test('checkGuideBudgets passes within caps and flags over-cap files', async () => {
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'digby-budget-'));
  try {
    await fs.writeFile(path.join(repoDir, 'AGENTS.md'), '# Guide\nShort brief.\n\n## Commands\nnpm test\n');
    await fs.mkdir(path.join(repoDir, '.digby', 'rules'), { recursive: true });
    await fs.writeFile(path.join(repoDir, '.digby', 'rules', '00-current-state.md'), '# State\nOK\n');
    const ok = await checkGuideBudgets(repoDir);
    assert.equal(ok.ok, true);

    await fs.writeFile(path.join(repoDir, '.digby', 'rules', '00-current-state.md'), 'x'.repeat(6500));
    const bad = await checkGuideBudgets(repoDir);
    assert.equal(bad.ok, false);
    assert.ok(bad.violations.some((v) => v.includes('00-current-state.md')));
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});

test('pushSkillsToPlatform creates new skills and upserts existing skills when update=true', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ method: init.method, url, body: init.body ? JSON.parse(init.body) : null });
    if (init.method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ skills: [{ id: 's1', name: 'existing' }] }) };
    }
    return { ok: true, status: init.method === 'POST' ? 201 : 200, json: async () => ({}) };
  };
  const res = await pushSkillsToPlatform({
    skills: [
      { name: 'existing', description: 'Refreshed', body: 'Updated body' },
      { name: 'brand-new', description: 'New', body: 'New body' },
    ],
    url: 'https://digby.example.test',
    token: 'placeholder-token-for-test',
    update: true,
    fetchImpl: fakeFetch,
  });
  assert.deepEqual(res, [
    { name: 'existing', status: 'updated' },
    { name: 'brand-new', status: 'created' },
  ]);
  assert.equal(calls.filter((c) => c.method === 'PATCH').length, 1);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
});
