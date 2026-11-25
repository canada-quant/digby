import { describe, expect, it } from 'vitest';
import { rehypeStreamWords, splitWords } from './rehype-stream-words';

describe('rehype-stream-words', () => {
  const shape = (value: string) => (splitWords(value) as any[]).map((n) => n.type === 'text' ? `[${n.value}]` : n.children[0].value);

  it('splits text into word spans, each carrying its trailing whitespace', () => {
    expect(shape('Heat pump  wins')).toEqual(['Heat ', 'pump  ', 'wins']);
    expect((splitWords('Heat pump') as any[])[0].properties.className).toEqual(['dg-word']);
  });

  it('keeps LEADING whitespace as plain text and loses no characters', () => {
    expect(shape(' after bold')).toEqual(['[ ]', 'after ', 'bold']);
    expect(shape('\n')).toEqual(['[\n]']);
    expect(shape('')).toEqual([]);
    for (const value of ['Heat pump  wins', '  two  lead', 'trail  ', 'a\nb\tc ', ' ', 'one']) {
      const joined = (splitWords(value) as any[]).map((n) => n.type === 'text' ? n.value : n.children[0].value).join('');
      expect(joined).toBe(value);
    }
  });

  it('wraps prose but never code', () => {
    const tree: any = {
      type: 'root',
      children: [
        { type: 'element', tagName: 'p', children: [{ type: 'text', value: 'a b' }] },
        { type: 'element', tagName: 'pre', children: [{ type: 'element', tagName: 'code', children: [{ type: 'text', value: 'x y' }] }] },
      ],
    };
    rehypeStreamWords()(tree);
    expect(tree.children[0].children.filter((c: any) => c.type === 'element').length).toBe(2);
    expect(tree.children[1].children[0].children).toEqual([{ type: 'text', value: 'x y' }]);
  });
});
