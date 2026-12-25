/**
 * Self-host hardening tests for upload.controller.ts & archive-upload.service.ts:
 *  - Strict single-backend allowlist: ONLY DIGBY_INSTANCE=selfhost or lite spills
 *    >8 MiB staged payloads to os.tmpdir() with owner-only 0o600 permissions so
 *    bounded 256 MiB Redis (allkeys-lru) never evicts live sessions, rate limits,
 *    or queues under concurrent folder .zip uploads.
 *  - staging / dev / typo / prod / unset fail closed to Redis (never spill).
 *  - cleanupStaleTmpFiles() sweeps stale cm_upload_<uuid>.json from os.tmpdir().
 *  - Atomic concurrency reservation in processUpload returns 429 + Retry-After: 5
 *    when >2 concurrent archive uploads run simultaneously, and async libuv
 *    inflation strips expanded secret filenames cleanly.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

const mockRedisSet = jest.fn(async (..._args: any[]) => 'OK');
const mockRedisGet = jest.fn(async (..._args: any[]) => null);

jest.mock('../../config/redis', () => ({
  __esModule: true,
  default: {
    set: (...args: any[]) => mockRedisSet(...args),
    get: (...args: any[]) => mockRedisGet(...args),
  },
}));

jest.mock('../../config/database', () => ({
  __esModule: true,
  default: {},
}));

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  saveAttachment,
  loadAttachment,
  cleanupStaleTmpFiles,
  processUpload,
  type Attachment,
} from './upload.controller';
import * as archiveSvc from './archive-upload.service';
import { writeZip } from './zip-writer';

describe('upload.controller self-host Redis protection & concurrency guard', () => {
  const origInstance = process.env.DIGBY_INSTANCE;
  const createdIds: string[] = [];

  afterEach(() => {
    jest.restoreAllMocks();
    mockRedisSet.mockClear();
    mockRedisGet.mockClear();
    for (const id of createdIds.splice(0)) {
      try { fs.unlinkSync(path.join(os.tmpdir(), `cm_upload_${id}.json`)); } catch { /* ignore */ }
    }
    if (origInstance === undefined) delete process.env.DIGBY_INSTANCE;
    else process.env.DIGBY_INSTANCE = origInstance;
  });

  test.each(['selfhost', 'lite'])(
    'spills >8 MiB payloads to os.tmpdir() with mode 0o600 on DIGBY_INSTANCE=%s without touching Redis',
    async (instanceKind) => {
      process.env.DIGBY_INSTANCE = instanceKind;
      const id = '11111111-1111-4111-8111-111111111111';
      createdIds.push(id);
      const largeAttachment: Attachment = {
        type: 'document',
        filename: 'project-folder.zip',
        mimeType: 'application/zip',
        base64: 'A'.repeat(9 * 1024 * 1024),
        extractedText: 'folder index',
      };

      await saveAttachment(id, largeAttachment);

      const expectedPath = path.join(os.tmpdir(), `cm_upload_${id}.json`);
      expect(mockRedisSet).not.toHaveBeenCalled();
      expect(fs.existsSync(expectedPath)).toBe(true);
      expect(fs.statSync(expectedPath).mode & 0o777).toBe(0o600);

      const loaded = await loadAttachment(id);
      expect(loaded?.filename).toBe('project-folder.zip');
      expect(loaded?.base64?.length).toBe(9 * 1024 * 1024);
    },
  );

  test.each(['prod', 'staging', 'dev', 'self-host-typo', ''])(
    'fails closed to Redis (never spills >8 MiB to tmp) for non-allowlisted DIGBY_INSTANCE=%p',
    async (instanceKind) => {
      if (instanceKind) process.env.DIGBY_INSTANCE = instanceKind;
      else delete process.env.DIGBY_INSTANCE;
      const id = '33333333-3333-4333-8333-333333333333';
      createdIds.push(id);
      const largeAttachment: Attachment = {
        type: 'document',
        filename: 'archive.zip',
        mimeType: 'application/zip',
        base64: 'B'.repeat(9 * 1024 * 1024),
      };

      await saveAttachment(id, largeAttachment);

      expect(mockRedisSet).toHaveBeenCalledTimes(1);
      expect(mockRedisSet).toHaveBeenCalledWith(
        `cm:upload:${id}`,
        expect.any(String),
        { EX: 5 * 60 },
      );
      expect(fs.existsSync(path.join(os.tmpdir(), `cm_upload_${id}.json`))).toBe(false);
    },
  );

  test('stores <=8 MiB payloads in Redis normally on DIGBY_INSTANCE=selfhost', async () => {
    process.env.DIGBY_INSTANCE = 'selfhost';
    const id = '22222222-2222-4222-8222-222222222222';
    createdIds.push(id);
    const smallAttachment: Attachment = {
      type: 'document',
      filename: 'notes.txt',
      mimeType: 'text/plain',
      extractedText: 'hello world',
    };

    await saveAttachment(id, smallAttachment);

    expect(mockRedisSet).toHaveBeenCalledTimes(1);
    expect(mockRedisSet).toHaveBeenCalledWith(
      `cm:upload:${id}`,
      expect.any(String),
      { EX: 15 * 60 },
    );
    expect(fs.existsSync(path.join(os.tmpdir(), `cm_upload_${id}.json`))).toBe(false);
  });

  test('cleanupStaleTmpFiles removes stale cm_upload_<uuid>.json files from os.tmpdir()', () => {
    const id = '44444444-4444-4444-8444-444444444444';
    const p = path.join(os.tmpdir(), `cm_upload_${id}.json`);
    fs.writeFileSync(p, '{}', { mode: 0o600 });
    expect(fs.existsSync(p)).toBe(true);

    cleanupStaleTmpFiles();

    expect(fs.existsSync(p)).toBe(false);
  });

  test('validateAndSanitizeZipArchiveAsync inflates off-thread and strips expanded secret names', async () => {
    const rawZip = writeZip([
      { name: 'repo/README.md', data: Buffer.from('# Hello\n') },
      { name: 'repo/credentials', data: Buffer.from('aws_secret=1') },
      { name: 'repo/token.json', data: Buffer.from('{"access_token":"x"}') },
      { name: 'repo/auth.json', data: Buffer.from('{"secret":"y"}') },
      { name: 'repo/id_ed448', data: Buffer.from('PRIVATE') },
      { name: 'repo/.gitconfig', data: Buffer.from('[url "https://tok@github.com"]') },
    ]);

    const res = await archiveSvc.validateAndSanitizeZipArchiveAsync(rawZip, 'repo.zip');
    expect(res.manifest.entries.map((e) => e.path)).toEqual(['repo/README.md']);
    expect(res.manifest.skippedCount).toBe(5);
  });

  test('atomic archive validation slot returns 429 + Retry-After: 5 when >2 uploads inflate concurrently', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const rawZip = writeZip([{ name: 'a/README.md', data: Buffer.from('hi') }]);
    const real = archiveSvc.validateAndSanitizeZipArchive(rawZip, 'a.zip');

    jest.spyOn(archiveSvc, 'validateAndSanitizeZipArchiveAsync').mockImplementation(async () => {
      await gate;
      return real;
    });

    const makeReqRes = () => {
      const headers: Record<string, string> = {};
      const res: any = {
        statusCode: 200,
        body: null,
        headers,
        setHeader: jest.fn((k: string, v: string) => { headers[k.toLowerCase()] = v; }),
        status: jest.fn(function (this: any, code: number) { this.statusCode = code; return this; }),
        json: jest.fn(function (this: any, payload: any) { this.body = payload; return this; }),
      };
      const req: any = {
        body: { filename: 'a.zip', mimeType: 'application/zip', base64: rawZip.toString('base64') },
        user: null,
      };
      return { req, res };
    };

    const r1 = makeReqRes();
    const r2 = makeReqRes();
    const r3 = makeReqRes();

    const p1 = processUpload(r1.req, r1.res);
    const p2 = processUpload(r2.req, r2.res);
    const p3 = processUpload(r3.req, r3.res);

    await p3;
    expect(r3.res.statusCode).toBe(429);
    expect(r3.res.headers['retry-after']).toBe('5');

    release();
    await Promise.all([p1, p2]);
    expect(r1.res.statusCode).toBe(200);
    expect(r2.res.statusCode).toBe(200);
  });
});
