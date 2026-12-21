jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const store = new Map<string, any>();
const mockPrisma: any = {
  contextStoreEntry: {
    findUnique: jest.fn(async ({ where }: any) => {
      const k = `${where.namespacePath_key.namespacePath}::${where.namespacePath_key.key}`;
      return store.has(k) ? { value: store.get(k), expiresAt: null } : null;
    }),
    upsert: jest.fn(async ({ where, create, update }: any) => {
      const k = `${where.namespacePath_key.namespacePath}::${where.namespacePath_key.key}`;
      store.set(k, (update ?? create).value);
      return {};
    }),
  },
};
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));

import {
  MAX_CANVAS_REVISIONS,
  appendRevisionToDoc,
  getCanvasRevision,
  listCanvasRevisions,
  recordCanvasRevisions,
} from './canvas-revisions.service';

beforeEach(() => {
  store.clear();
  jest.clearAllMocks();
});

describe('canvas-revisions.service (SOTA Phase 4B)', () => {
  it('records, lists newest-first, and fetches specific versions', async () => {
    await recordCanvasRevisions('cv-1', [
      { version: 1, title: 'App', type: 'react', language: 'tsx', content: 'v1', savedBy: 'assistant' },
      { version: 2, title: 'App v2', type: 'react', language: 'tsx', content: 'v2', savedBy: 'user' },
    ]);

    const list = await listCanvasRevisions('cv-1');
    expect(list.map((r) => r.version)).toEqual([2, 1]);
    expect(list[0].content).toBe('v2');

    const v1 = await getCanvasRevision('cv-1', 1);
    expect(v1?.content).toBe('v1');
    expect(await getCanvasRevision('cv-1', 99)).toBeNull();
  });

  it('caps stored history at MAX_CANVAS_REVISIONS keeping newest versions', () => {
    let doc: { v: 1; revisions: any[] } = { v: 1, revisions: [] };
    for (let v = 1; v <= MAX_CANVAS_REVISIONS + 5; v++) {
      doc = appendRevisionToDoc(doc, {
        version: v,
        title: `Title ${v}`,
        type: 'document',
        language: null,
        content: `Body ${v}`,
        savedBy: 'user',
      });
    }
    expect(doc.revisions).toHaveLength(MAX_CANVAS_REVISIONS);
    expect(doc.revisions[0].version).toBe(6);
    expect(doc.revisions[doc.revisions.length - 1].version).toBe(MAX_CANVAS_REVISIONS + 5);
  });
});
