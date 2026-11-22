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

  // #138: the Lite image runs the same `npm run build`, but its Dockerfile copies an
  // allowlist (and its .dockerignore lets only that list through). #124 moved the build
  // to tsconfig.build.json without adding it there, so the Lite build failed with
  // TS5058 until this pin and the copy landed together.
  it('every image that runs the backend build ships tsconfig.build.json into the build stage', () => {
    const repo = path.join(root, '..');
    const lite = fs.readFileSync(path.join(repo, 'docker/images/lite/Dockerfile'), 'utf8');
    const liteIgnore = fs.readFileSync(path.join(repo, 'docker/images/lite/Dockerfile.dockerignore'), 'utf8');
    expect(lite).toMatch(/npm run build/);
    expect(lite).toMatch(/^COPY [^\n]*backend\/tsconfig\.build\.json[^\n]* \.\/$/m);
    expect(liteIgnore.split('\n')).toContain('!backend/tsconfig.build.json');
    // The main backend image builds from backend/ with a denylist .dockerignore; it must
    // not exclude the build config.
    const backendIgnore = path.join(root, '.dockerignore');
    if (fs.existsSync(backendIgnore)) {
      expect(fs.readFileSync(backendIgnore, 'utf8').split('\n').map((l) => l.trim())).not.toContain('tsconfig.build.json');
    }
  });

  it('the typecheck config still includes the tests', () => {
    const cfg = JSON.parse(read('tsconfig.json'));
    expect(cfg.include).toEqual(['src/**/*']);
    expect(JSON.stringify(cfg.exclude)).not.toContain('.test.ts');
  });
});
