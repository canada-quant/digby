/**
 * The production build compiles sources only (helm-kind on #124: the backend
 * image's `npm run build` ran tsc out of its 4 GB heap once the program held
 * ~1,900 test files beside ~1,170 sources; without them tsc needs ~2.3 GB).
 * The typecheck and jest keep the full tsconfig.json, tests included.
 */
import * as fs from 'fs';
import * as path from 'path';

const root = path.join(__dirname, '..');
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');

describe('backend build config', () => {
  it('npm run build uses tsconfig.build.json', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.scripts.build).toBe('tsc -p tsconfig.build.json');
  });

  it('tsconfig.build.json extends tsconfig.json and drops test files as roots', () => {
    const cfg = JSON.parse(read('tsconfig.build.json'));
    expect(cfg.extends).toBe('./tsconfig.json');
    expect(cfg.exclude).toEqual(expect.arrayContaining(['src/**/*.test.ts', 'src/**/*.spec.ts', 'node_modules']));
  });

  it('the typecheck config still includes the tests', () => {
    const cfg = JSON.parse(read('tsconfig.json'));
    expect(cfg.include).toEqual(['src/**/*']);
    expect(JSON.stringify(cfg.exclude)).not.toContain('.test.ts');
  });
});
