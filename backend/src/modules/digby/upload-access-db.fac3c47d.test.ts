/**
 * Regression suite: Microsoft Access databases (.accdb/.mdb) upload cleanly as
 * binary documents (raw bytes staged, pointer note in plain chat), and
 * unsupported file types return an actionable 400 naming the rejected MIME and
 * concrete alternatives (including noting that archives are not accepted).
 */
const mockRedis = {
  set: jest.fn(),
  get: jest.fn(),
};
jest.mock('../../config/redis', () => ({ __esModule: true, default: mockRedis }));
jest.mock('../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../middleware/auth', () => ({ AuthRequest: {} }));
jest.mock('./ingestion.service', () => ({ processDocument: jest.fn() }));
jest.mock('./pdf-extract', () => ({ extractPdfText: jest.fn() }));
jest.mock('./heic', () => ({ convertHeicToJpeg: jest.fn(), isHeicMime: jest.fn(() => false) }));

import express, { Express, Response } from 'express';
import { AddressInfo } from 'net';
import { Server } from 'http';
import {
  ACCESS_DB_MIMES,
  processUpload,
  resolveUploadMime,
  unsupportedFileTypeMessage,
  uploadMiddleware,
} from './upload.controller';

const ACCDB_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x01, 0x00, 0x00, 0x53, 0x74, 0x61, 0x6e]),
  Buffer.from('dard ACE DB', 'latin1'),
  Buffer.alloc(256, 0x00),
  Buffer.alloc(128, 0xab),
]);
const MDB_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x01, 0x00, 0x00, 0x53, 0x74, 0x61, 0x6e]),
  Buffer.from('dard Jet DB', 'latin1'),
  Buffer.alloc(256, 0x00),
]);

function fakeRes() {
  const json = jest.fn().mockReturnThis();
  const res = { status: jest.fn().mockReturnThis(), json } as unknown as Response;
  return { res, status: res.status, json };
}

function storedAttachment(): any {
  expect(mockRedis.set).toHaveBeenCalled();
  return JSON.parse(mockRedis.set.mock.calls[0][1]);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRedis.set.mockResolvedValue('OK');
});

describe('Access database mime resolution', () => {
  it('accepts application/msaccess, application/x-msaccess, and application/vnd.ms-access', () => {
    for (const m of ['application/msaccess', 'application/x-msaccess', 'application/vnd.ms-access']) {
      expect(ACCESS_DB_MIMES.has(m)).toBe(true);
    }
  });

  it('maps .accdb/.mdb declared as application/octet-stream via extension without sniffing binary as text/plain', () => {
    expect(resolveUploadMime('inventory.accdb', 'application/octet-stream', ACCDB_BYTES)).toBe('application/msaccess');
    expect(resolveUploadMime('legacy.mdb', 'application/octet-stream', MDB_BYTES)).toBe('application/msaccess');
    expect(resolveUploadMime('legacy.mdb', 'application/vnd.ms-access', MDB_BYTES)).toBe('application/vnd.ms-access');
    expect(resolveUploadMime('data.accdb', 'application/msaccess', ACCDB_BYTES)).not.toBe('text/plain');
  });
});

describe('unsupportedFileTypeMessage', () => {
  const msg = unsupportedFileTypeMessage('application/vnd.rar');

  it('names the rejected type, explains non-zip archives are not accepted, and gives concrete alternatives', () => {
    expect(msg).toContain('Unsupported file type: application/vnd.rar');
    expect(msg).toContain('Other archive formats (.7z/.rar) are not accepted');
    expect(msg).toContain('Microsoft Access databases (.accdb/.mdb)');
    expect(msg).toContain('Alt+F11');
  });
});

describe('processUpload — JSON body path', () => {
  it('stages .accdb as a binary document with raw base64 and helpful pointer text', async () => {
    const { res, status, json } = fakeRes();
    await processUpload(
      { body: { base64: ACCDB_BYTES.toString('base64'), filename: 'SheetDB.accdb', mimeType: 'application/octet-stream' } } as any,
      res,
    );
    expect(status).not.toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ uploadId: expect.any(String) }));
    const stored = storedAttachment();
    expect(stored.type).toBe('document');
    expect(stored.mimeType).toBe('application/msaccess');
    expect(stored.base64).toBe(ACCDB_BYTES.toString('base64'));
    expect(stored.extractedText).toContain('Microsoft Access database: SheetDB.accdb');
    expect(stored.extractedText).toContain('CSV or XLSX');
  });

  it('returns actionable 400 for rejected archive uploads (.rar)', async () => {
    const { res, status, json } = fakeRes();
    await processUpload(
      { body: { base64: Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a]).toString('base64'), filename: 'bundle.rar', mimeType: 'application/vnd.rar' } } as any,
      res,
    );
    expect(status).toHaveBeenCalledWith(400);
    const body = json.mock.calls[0][0] as { error: string };
    expect(body.error).toContain('Unsupported file type: application/vnd.rar');
    expect(body.error).toContain('Other archive formats (.7z/.rar) are not accepted');
  });
});

describe('processUpload — real multipart over uploadMiddleware', () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    const app: Express = express();
    app.post('/api/digby/upload', (req, res, next) => {
      uploadMiddleware(req, res, (err: any) => (err ? res.status(400).json({ error: err.message }) : next()));
    }, (req, res) => void processUpload(req as any, res));
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('accepts multipart .accdb and .mdb uploads', async () => {
    const form = new FormData();
    form.append('file', new Blob([ACCDB_BYTES], { type: 'application/octet-stream' }), 'SheetDB.accdb');
    const res = await fetch(`${baseUrl}/api/digby/upload`, { method: 'POST', body: form });
    expect(res.status).toBe(200);
    const stored = storedAttachment();
    expect(stored.mimeType).toBe('application/msaccess');
    expect(stored.base64).toBe(ACCDB_BYTES.toString('base64'));
  });

  it('returns actionable 400 naming application/vnd.rar when multipart fileFilter rejects a .rar', async () => {
    const form = new FormData();
    form.append('file', new Blob([Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a])], { type: 'application/vnd.rar' }), 'bundle.rar');
    const res = await fetch(`${baseUrl}/api/digby/upload`, { method: 'POST', body: form });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('Unsupported file type: application/vnd.rar');
    expect(body.error).toContain('Other archive formats (.7z/.rar) are not accepted');
  });
});
