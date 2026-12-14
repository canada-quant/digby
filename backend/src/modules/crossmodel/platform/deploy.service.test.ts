import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { deployDefaultMode, deployEnabled, deployPending, readDeployStatus, readRunningBuild, requestDeploy } from './deploy.service';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deploy-test-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('requestDeploy', () => {
  it('writes an atomic request with NO tag when none is given — the operator .env pin is kept (M1)', async () => {
    const req = await requestDeploy({ mode: 'pull', by: 'example-user@example.com' }, dir);
    expect(req).toMatchObject({ mode: 'pull', tag: '', by: 'example-user@example.com' });
    const onDisk = JSON.parse(await fs.readFile(path.join(dir, 'request.json'), 'utf8'));
    expect(onDisk).toMatchObject({ mode: 'pull', tag: '', by: 'example-user@example.com' });
    expect(await deployPending(dir)).toBe(true);
  });

  it('passes an explicit safe tag through (pinned operator request)', async () => {
    const req = await requestDeploy({ mode: 'pull', tag: '1.0.3', by: 'a@b.c' }, dir);
    expect(req.tag).toBe('1.0.3');
    const onDisk = JSON.parse(await fs.readFile(path.join(dir, 'request.json'), 'utf8'));
    expect(onDisk.tag).toBe('1.0.3');
  });

  it('rejects an unsafe tag', async () => {
    await expect(requestDeploy({ mode: 'pull', tag: '../evil' }, dir)).rejects.toMatchObject({ status: 400 });
  });

  it('rejects an unknown mode', async () => {
    await expect(requestDeploy({ mode: 'build' }, dir)).rejects.toMatchObject({ status: 400 });
  });

  it('queues a fork self-deploy when mode is "fork" (2026-11-23 fork-first design)', async () => {
    const req = await requestDeploy({ mode: 'fork', by: 'owner@example.com' }, dir);
    expect(req).toMatchObject({ mode: 'fork', tag: '', by: 'owner@example.com' });
    const onDisk = JSON.parse(await fs.readFile(path.join(dir, 'request.json'), 'utf8'));
    expect(onDisk.mode).toBe('fork');
  });

  it('omitted mode falls back to the process default (pull when unset — upstream behaviour unchanged)', async () => {
    const prev = process.env.DEPLOY_DEFAULT_MODE;
    delete process.env.DEPLOY_DEFAULT_MODE;
    try {
      const req = await requestDeploy({ by: 'x@y.z' }, dir);
      expect(req.mode).toBe('pull');
    } finally {
      if (prev !== undefined) process.env.DEPLOY_DEFAULT_MODE = prev;
    }
  });

  it('omitted mode becomes fork when DEPLOY_DEFAULT_MODE=fork (fork-first install)', async () => {
    const prev = process.env.DEPLOY_DEFAULT_MODE;
    process.env.DEPLOY_DEFAULT_MODE = 'fork';
    try {
      const req = await requestDeploy({ by: 'x@y.z' }, dir);
      expect(req.mode).toBe('fork');
    } finally {
      if (prev !== undefined) process.env.DEPLOY_DEFAULT_MODE = prev;
      else delete process.env.DEPLOY_DEFAULT_MODE;
    }
  });

  it('an explicit mode always beats DEPLOY_DEFAULT_MODE', async () => {
    const prev = process.env.DEPLOY_DEFAULT_MODE;
    process.env.DEPLOY_DEFAULT_MODE = 'fork';
    try {
      const req = await requestDeploy({ mode: 'pull' }, dir);
      expect(req.mode).toBe('pull');
    } finally {
      if (prev !== undefined) process.env.DEPLOY_DEFAULT_MODE = prev;
      else delete process.env.DEPLOY_DEFAULT_MODE;
    }
  });
});

describe('status + enable flag', () => {
  it('reads a written status', async () => {
    const status = { at: '2026-11-12T00:00:00Z', mode: 'pull', tag: 'latest', result: 'success' as const, revision: 'abc' };
    await fs.writeFile(path.join(dir, 'status.json'), JSON.stringify(status));
    expect(await readDeployStatus(dir)).toEqual(status);
  });

  it('returns null for a missing/corrupt status', async () => {
    expect(await readDeployStatus(dir)).toBeNull();
    await fs.writeFile(path.join(dir, 'status.json'), '{not json');
    expect(await readDeployStatus(dir)).toBeNull();
  });

  it('arms only on 1/true/on', () => {
    expect(deployEnabled({ DEPLOY_ENABLED: '1' } as any)).toBe(true);
    expect(deployEnabled({ DEPLOY_ENABLED: 'true' } as any)).toBe(true);
    expect(deployEnabled({ DEPLOY_ENABLED: 'on' } as any)).toBe(true);
    expect(deployEnabled({ DEPLOY_ENABLED: '' } as any)).toBe(false);
    expect(deployEnabled({ DEPLOY_ENABLED: '0' } as any)).toBe(false);
  });

  it('default mode: fork only on the exact value; anything else falls back to pull (a typo must not brick the button)', () => {
    expect(deployDefaultMode({ DEPLOY_DEFAULT_MODE: 'fork' } as any)).toBe('fork');
    expect(deployDefaultMode({ DEPLOY_DEFAULT_MODE: 'FORK' } as any)).toBe('fork');
    expect(deployDefaultMode({ DEPLOY_DEFAULT_MODE: 'pull' } as any)).toBe('pull');
    expect(deployDefaultMode({ DEPLOY_DEFAULT_MODE: 'forkk' } as any)).toBe('pull');
    expect(deployDefaultMode({} as any)).toBe('pull');
  });

  it('readRunningBuild pairs validated DEPLOY_SHA with deployDefaultMode', () => {
    expect(
      readRunningBuild({
        DEPLOY_SHA: 'd7815398c486561add7b8fc56a358d3f4278796d',
        DEPLOY_DEFAULT_MODE: 'fork',
      } as any),
    ).toEqual({
      revision: 'd7815398c486561add7b8fc56a358d3f4278796d',
      mode: 'fork',
    });
    expect(readRunningBuild({ DEPLOY_SHA: 'dev' } as any)).toEqual({
      revision: null,
      mode: 'pull',
    });
  });
});
