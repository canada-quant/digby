import { describe, expect, it } from 'vitest';
import { attachCanvasesToMessages, upsertCanvasItem, type UpsertableCanvas } from './canvas-attach';

const t = (s: number) => new Date(Date.UTC(2026, 9, 6, 12, 0, s)).toISOString();

describe('attachCanvasesToMessages', () => {
  it('a canvas lands on the first answer created at or after it', () => {
    const msgs = [
      { id: 'u1', role: 'user', createdAt: t(0) },
      { id: 'a1', role: 'assistant', createdAt: t(30) },
      { id: 'u2', role: 'user', createdAt: t(40) },
      { id: 'a2', role: 'assistant', createdAt: t(90) },
    ];
    const map = attachCanvasesToMessages(msgs, [{ id: 'c1', createdAt: t(20) }, { id: 'c2', createdAt: t(60) }]);
    expect(map.get('a1')?.map((c) => c.id)).toEqual(['c1']);
    expect(map.get('a2')?.map((c) => c.id)).toEqual(['c2']);
  });

  it('never pins a canvas far older than the next answer, or one with no stamp', () => {
    const msgs = [{ id: 'a1', role: 'assistant', createdAt: t(0) }];
    const old = new Date(Date.parse(t(0)) - 2 * 60 * 60 * 1000).toISOString();
    const map = attachCanvasesToMessages(msgs, [{ id: 'c1', createdAt: old }, { id: 'c2' }]);
    expect(map.size).toBe(0);
  });

  it('a canvas after the last answer stays unattached', () => {
    const map = attachCanvasesToMessages([{ id: 'a1', role: 'assistant', createdAt: t(0) }], [{ id: 'c1', createdAt: t(50) }]);
    expect(map.size).toBe(0);
  });
});

describe('upsertCanvasItem', () => {
  it('appends new canvases and replaces existing canvases in place while preserving createdAt', () => {
    const initial: UpsertableCanvas[] = [
      { id: 'c1', title: 'Plan', type: 'document', language: null, content: 'v1', version: 1, createdAt: t(10) },
    ];
    const updated = upsertCanvasItem(initial, { id: 'c1', content: 'v2', version: 2 }, 'fallback-1', t(40));
    expect(updated.id).toBe('c1');
    expect(updated.canvases).toHaveLength(1);
    expect(updated.canvases[0]).toMatchObject({ id: 'c1', title: 'Plan', content: 'v2', version: 2, createdAt: t(10), updatedAt: t(40) });

    const added = upsertCanvasItem(updated.canvases, { id: 'c2', title: 'Code', type: 'code', language: 'ts', content: 'x=1' }, 'fallback-2', t(50));
    expect(added.id).toBe('c2');
    expect(added.canvases).toHaveLength(2);
    expect(added.canvases[1]).toMatchObject({ id: 'c2', title: 'Code', type: 'code', language: 'ts', version: 1, createdAt: t(50) });
  });
});
