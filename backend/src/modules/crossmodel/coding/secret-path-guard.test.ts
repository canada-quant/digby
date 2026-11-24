/**
 * Pure tests for the cross-session secret-path guard (secret-path-guard.ts):
 * which repo-relative paths are never served from another session's worktree.
 * The serve paths themselves are exercised in worktree-secret-reads.test.ts
 * and platform/coord-tools.secret-paths.test.ts.
 */

import {
  isDeniedSecretPath,
  isSecretBasename,
  secretRefusalMessage,
  secretRefusalBody,
  ignoredRefusalMessage,
  SECRET_PATH_STATUS,
} from './secret-path-guard';

describe('isDeniedSecretPath / isSecretBasename', () => {
  test('.env and the variant family are denied', () => {
    expect(isDeniedSecretPath('.env')).toBe(true);
    expect(isDeniedSecretPath('.env.local')).toBe(true);
    expect(isDeniedSecretPath('.env.production')).toBe(true);
    expect(isDeniedSecretPath('backend/.env')).toBe(true);
    expect(isDeniedSecretPath('./.env')).toBe(true);
    expect(isDeniedSecretPath('a/b/.env.local')).toBe(true);
    expect(isDeniedSecretPath('.env.')).toBe(true); // degenerate, never a template
  });

  test('templates are the carve-out — readable', () => {
    expect(isDeniedSecretPath('.env.example')).toBe(false);
    expect(isDeniedSecretPath('.env.sample')).toBe(false);
    expect(isDeniedSecretPath('.env.template')).toBe(false);
    expect(isDeniedSecretPath('.env.default')).toBe(false);
    expect(isDeniedSecretPath('.env.defaults')).toBe(false);
    expect(isDeniedSecretPath('backend/.env.example')).toBe(false);
  });

  test('.digby/secrets is denied at any depth', () => {
    expect(isDeniedSecretPath('.digby/secrets/x.env')).toBe(true);
    expect(isDeniedSecretPath('.digby/secrets/anything.txt')).toBe(true);
    expect(isDeniedSecretPath('sub/.digby/secrets/x.txt')).toBe(true);
    expect(isDeniedSecretPath('deep/nest/.digby/secrets/k')).toBe(true);
  });

  test('credential filenames and key extensions are denied', () => {
    expect(isDeniedSecretPath('id_rsa')).toBe(true);
    expect(isDeniedSecretPath('ssh/id_ed25519')).toBe(true);
    expect(isDeniedSecretPath('deploy/cert.pem')).toBe(true);
    expect(isDeniedSecretPath('tls/server.key')).toBe(true);
    expect(isDeniedSecretPath('certs/bundle.p12')).toBe(true);
    expect(isDeniedSecretPath('certs/bundle.pfx')).toBe(true);
    expect(isDeniedSecretPath('gcp/credentials.json')).toBe(true);
    expect(isDeniedSecretPath('k8s/secrets.yaml')).toBe(true);
    expect(isDeniedSecretPath('k8s/secrets.yml')).toBe(true);
    expect(isDeniedSecretPath('secrets.json')).toBe(true);
    expect(isDeniedSecretPath('.npmrc')).toBe(true);
    expect(isDeniedSecretPath('home/.netrc')).toBe(true);
    expect(isDeniedSecretPath('.pypirc')).toBe(true);
    expect(isDeniedSecretPath('web/.htpasswd')).toBe(true);
  });

  test('CASE variants are denied (case-folding filesystems alias them)', () => {
    expect(isDeniedSecretPath('.ENV')).toBe(true);
    expect(isDeniedSecretPath('.Env.Local')).toBe(true);
    expect(isDeniedSecretPath('.Digby/Secrets/x')).toBe(true);
    expect(isDeniedSecretPath('backend/.ENV')).toBe(true);
    expect(isDeniedSecretPath('Credentials.JSON')).toBe(true);
    expect(isDeniedSecretPath('tls/SERVER.KEY')).toBe(true);
  });

  test('trailing-whitespace names (.env␠ / .env⇥) are denied', () => {
    expect(isSecretBasename('.env ')).toBe(true);
    expect(isSecretBasename('.env\t')).toBe(true);
    expect(isSecretBasename('.ENV ')).toBe(true);
    expect(isDeniedSecretPath('.env ')).toBe(true);
    expect(isDeniedSecretPath('backend/.env\t')).toBe(true);
    // the template carve-out survives a trailing space too
    expect(isSecretBasename('.env.example ')).toBe(false);
  });

  test('more dotenv shapes: .envrc and <name>.env are denied; <template>.env stays readable', () => {
    expect(isDeniedSecretPath('.envrc')).toBe(true);
    expect(isDeniedSecretPath('svc/.envrc')).toBe(true);
    expect(isDeniedSecretPath('prod.env')).toBe(true);
    expect(isDeniedSecretPath('deploy/app.env')).toBe(true);
    expect(isDeniedSecretPath('Staging.ENV')).toBe(true);
    expect(isDeniedSecretPath('example.env')).toBe(false);
    expect(isDeniedSecretPath('config/app.example.env')).toBe(false);
    expect(isDeniedSecretPath('sample.env')).toBe(false);
    expect(isDeniedSecretPath('app.template.env')).toBe(false);
    expect(isDeniedSecretPath('.env.example')).toBe(false); // unchanged
  });

  test('git / cloud / container / cluster credential stores are denied', () => {
    expect(isDeniedSecretPath('.git-credentials')).toBe(true);
    expect(isDeniedSecretPath('home/.git-credentials')).toBe(true);
    expect(isDeniedSecretPath('.aws/credentials')).toBe(true);
    expect(isDeniedSecretPath('.aws/config')).toBe(true);
    expect(isDeniedSecretPath('home/user/.AWS/Credentials')).toBe(true);
    expect(isDeniedSecretPath('.docker/config.json')).toBe(true);
    expect(isDeniedSecretPath('ci/.docker/config.json')).toBe(true);
    expect(isDeniedSecretPath('kubeconfig')).toBe(true);
    expect(isDeniedSecretPath('ops/kubeconfig')).toBe(true);
    expect(isDeniedSecretPath('.kube/config')).toBe(true);
    expect(isDeniedSecretPath('home/.kube/config')).toBe(true);
  });

  test('Terraform values / state and keystores are denied', () => {
    expect(isDeniedSecretPath('infra/terraform.tfvars')).toBe(true);
    expect(isDeniedSecretPath('infra/prod.tfvars.json')).toBe(true);
    expect(isDeniedSecretPath('terraform.tfstate')).toBe(true);
    expect(isDeniedSecretPath('infra/terraform.tfstate.backup')).toBe(true);
    expect(isDeniedSecretPath('keys/putty.ppk')).toBe(true);
    expect(isDeniedSecretPath('android/release.jks')).toBe(true);
    expect(isDeniedSecretPath('android/debug.keystore')).toBe(true);
  });

  test('the same NAMES outside those directories stay readable (no collision with source files)', () => {
    expect(isDeniedSecretPath('config.json')).toBe(false);
    expect(isDeniedSecretPath('src/config.json')).toBe(false);
    expect(isDeniedSecretPath('docker/config.json')).toBe(false);
    expect(isDeniedSecretPath('.docker/daemon.json')).toBe(false);
    expect(isDeniedSecretPath('config')).toBe(false);
    expect(isDeniedSecretPath('kube/config')).toBe(false);
    expect(isDeniedSecretPath('.kube/cache/discovery.json')).toBe(false);
    expect(isDeniedSecretPath('credentials')).toBe(false);
    expect(isDeniedSecretPath('aws/credentials.md')).toBe(false);
    expect(isDeniedSecretPath('.aws/config.ts')).toBe(false);
    expect(isDeniedSecretPath('src/aws/config.ts')).toBe(false);
    expect(isDeniedSecretPath('infra/main.tf')).toBe(false);
    expect(isDeniedSecretPath('infra/variables.tf')).toBe(false);
    expect(isDeniedSecretPath('src/envrc.ts')).toBe(false);
    expect(isDeniedSecretPath('src/environment.ts')).toBe(false);
    expect(isDeniedSecretPath('docs/kubeconfig.md')).toBe(false);
    expect(isDeniedSecretPath('src/keystore.ts')).toBe(false);
  });

  test('ordinary paths are NOT denied (the readability floor)', () => {
    expect(isDeniedSecretPath('README.md')).toBe(false);
    expect(isDeniedSecretPath('src/index.ts')).toBe(false);
    expect(isDeniedSecretPath('.gitignore')).toBe(false);
    expect(isDeniedSecretPath('package.json')).toBe(false);
    expect(isDeniedSecretPath('src/env.ts')).toBe(false);
    expect(isDeniedSecretPath('docs/secrets.md')).toBe(false);
    expect(isDeniedSecretPath('keys/README')).toBe(false);
    expect(isDeniedSecretPath('src/keyboard.tsx')).toBe(false);
    expect(isDeniedSecretPath('')).toBe(false);
    expect(isDeniedSecretPath('.')).toBe(false);
    // .digby itself (rules/notes) is NOT the secrets dir.
    expect(isDeniedSecretPath('.digby/rules/00-current-state.md')).toBe(false);
    expect(isDeniedSecretPath('.digby/secrets-notes.md')).toBe(false);
    expect(isDeniedSecretPath('.digbyignore')).toBe(false);
  });

  test('isSecretBasename tolerates junk input', () => {
    expect(isSecretBasename('')).toBe(false);
    expect(isSecretBasename(undefined as unknown as string)).toBe(false);
    expect(isSecretBasename('noext')).toBe(false);
  });
});

describe('refusal shapes', () => {
  test('403, and the message names the path and why — never its content', () => {
    expect(SECRET_PATH_STATUS).toBe(403);
    const m = secretRefusalMessage('backend/.env');
    expect(m).toMatch(/^Secrets file refused: backend\/\.env is a secrets path/);
    expect(m).toMatch(/\.env\.example/);
    expect(secretRefusalBody('backend/.env')).toEqual({ error: m });
  });

  test('the soft-layer refusal names the ignore rules honestly', () => {
    const m = ignoredRefusalMessage('deploy-key.asc');
    expect(m).toMatch(/^Protected path refused: deploy-key\.asc is excluded by the target worktree's ignore rules/);
    expect(m).toMatch(/\.digbyignore/);
  });
});
