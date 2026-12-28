import { safeLoadError } from './report-guard';

// Ticket c9493f91 — the tail invariant behind a credential a text broke at "//9" (conductor
// probe of ba841348, replayed row for row through `safeLoadError`). One table, driven on the
// withheld-URL exit and on the direct "//9" exit, with every gap a text breaks a line at.
const HOST = 'https://app.example.com';
const EXITS = {
  'withheld URL': `${HOST}/reset/AbCdEf12GhIjKlMnOpQrStUv`,
  'path then //9': `${HOST}/reset/Gq4 //9`,
  'bare host then //9': `${HOST}//9`,
};
const GAPS = [' ', '\n', '\t'];
const FILLERS = ['', 'with', 'with a', 'the', 'and the', 'to the', 'by the', 'for', 'his', 'a with his a', 'a a a a', 'the a with his a'];
const NAMES = ['1Password', '1PASSWORD', '7ZIP', 'IPv6', '7zip', '2fa', '3d'];
const CONSECUTIVE = ['7zip 2fa', '3d 3d', '1Password 7zip', '3d with 3d'];
const ATTACHED = ['THE', 'with-', 'The'];

function directRow(exit: string, between: string, name: string, gap: string): string {
  const head = exit === EXITS['withheld URL'] ? exit : `${exit} Umw 2rJ`;
  return `failed ${head}${gap}${between ? `${between}${gap}` : ''}${name}${gap}because page closed`;
}

describe('c9493f91 — the tail invariant on the withheld-URL exit and the direct "//9" exits (conductor probe of ba841348)', () => {
  for (const [label, exit] of Object.entries(EXITS)) {
    it(`${label}: a listed name behind only filler never prints, in capitals or lowercase`, () => {
      for (const gap of GAPS) {
        for (const name of NAMES) {
          expect(safeLoadError(directRow(exit, '', name, gap))).not.toMatch(new RegExp(`\\b${name}\\b`, 'i'));
          for (const between of FILLERS.slice(1)) {
            const row = safeLoadError(directRow(exit, between, name, gap));
            expect(row).not.toMatch(new RegExp(`\\b${name}\\b`, 'i'));
            expect(row).not.toMatch(/Umw|2rJ|Gq4|\/\/9/);
          }
        }
      }
    });

    it(`${label}: a listed name right behind another is withheld too`, () => {
      for (const gap of GAPS) {
        for (const names of CONSECUTIVE) {
          const row = safeLoadError(directRow(exit, 'with', names.replace(/ /g, gap), gap));
          expect(row).not.toMatch(/7zip|2fa|3d|1Password/i);
        }
      }
    });

    it(`${label}: filler written in capitals or carrying a separator is still filler`, () => {
      for (const gap of GAPS) {
        for (const between of ATTACHED) {
          for (const name of ['7zip', '2fa', '1Password']) {
            expect(safeLoadError(directRow(exit, between, name, gap))).not.toMatch(new RegExp(`\\b${name}\\b`, 'i'));
          }
        }
      }
    });

    it(`${label}: a run of only pieces with the message behind it stays as before`, () => {
      const before: Record<string, string> = {
        'withheld URL': `failed ${HOST}/reset/redacted because page closed`,
        'path then //9': `failed ${HOST}/redacted because page closed`,
        // the bare host printed '.../redacted closed' at ba841348: the direct run took 'because page'
        // with it; it now ends at the word, as on the other exits
        'bare host then //9': `failed ${HOST}/redacted because page closed`,
      };
      expect(safeLoadError(`failed ${exit} Umw 2rJ because page closed`)).toBe(before[label]);
      expect(safeLoadError(`failed ${exit} Umw 2rJ with 5000ms page closed`)).toContain('5000ms');
    });
  }

  it('the filler test, named: filler is a function word or a lowercase word the word reading takes', () => {
    // `isTailFiller` = FUNCTION_WORDS has the core lowercased, or the core is all lowercase and
    // `isMessageWordPiece` holds. A filler piece is withheld with the tail, never printed
    // ('qwerty' is filler by that reading, a known cost). A lowercase token-shaped piece the
    // word reading does not take ('zxqvwwk') is NOT filler and ends the stretch; the join beside
    // a URL withheld already withholds it anyway
    expect(safeLoadError(`x ${HOST}/reset/AbCdEf12GhIjKlMnOpQrStUv qwerty 1Password because page closed`))
      .toBe(`x ${HOST}/reset/redacted because page closed`);
    expect(safeLoadError(`x ${HOST}/reset/AbCdEf12GhIjKlMnOpQrStUv zxqvwwk 1Password because page closed`))
      .toBe(`x ${HOST}/reset/redacted because page closed`);
    expect(safeLoadError(`See ${HOST}/login qwerty 1Password because page closed`))
      .toBe(`See ${HOST}/login qwerty 1Password because page closed`);
  });
});
