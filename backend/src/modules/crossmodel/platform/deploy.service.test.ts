import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { deployEnabled, deployPending, readDeployStatus, requestDeploy } from './deploy.service';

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
});