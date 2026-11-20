/**
 * SUP-4 — the shared meeting logic is ONE file in two places:
 *   browser-service/src/meeting/shared.ts           (the browser service builds
 *                                                   from its own directory)
 *   backend/src/modules/crossmodel/meetings/meeting-shared.ts
 * They must stay byte-identical, so the caption merger, the "Digby leave"
 * detector and the URL redaction the browser service runs are exactly the
 * ones CI tests here. Edit one, copy it over the other.
 */

import { readFileSync } from 'fs';
import { join } from 'path';

// __dirname is backend/src/modules/crossmodel/meetings → five levels up is the repo root.
const REPO = join(__dirname, '..', '..', '..', '..', '..');

describe('meeting-shared parity', () => {
  it('backend meeting-shared.ts and browser-service shared.ts are identical', () => {
    const backend = readFileSync(join(__dirname, 'meeting-shared.ts'), 'utf8');
    const service = readFileSync(join(REPO, 'browser-service', 'src', 'meeting', 'shared.ts'), 'utf8');
    expect(service).toBe(backend);
  });

  it('the copy imports nothing (it must build in both packages)', () => {
    const src = readFileSync(join(__dirname, 'meeting-shared.ts'), 'utf8');
    expect(src).not.toMatch(/^\s*import\s/m);
    expect(src).not.toMatch(/\brequire\(/);
  });
});
