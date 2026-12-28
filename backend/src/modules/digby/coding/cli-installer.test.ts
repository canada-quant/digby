/**
 * Tests for the self-hosted CLI one-line installer generator (cli-installer.ts).
 */

import {
  DEFAULT_CLI_REPO_REF,
  DEFAULT_CLI_REPO_URL,
  renderCliInstallScript,
  resolveCliInstallConfig,
  resolveCliInstallOrigin,
  sanitizeCliOrigin,
  serveCliInstallScript,
} from './cli-installer';

describe('cli-installer', () => {
  it('sanitizes valid http/https origins and rejects shell-injection or malformed inputs', () => {
    expect(sanitizeCliOrigin('https://digby.example.com/')).toBe('https://digby.example.com');
    expect(sanitizeCliOrigin('http://localhost:8080/some/path')).toBe('http://localhost:8080');
    expect(sanitizeCliOrigin("https://evil.test/$(whoami)")).toBeNull();
    expect(sanitizeCliOrigin("https://evil.test';rm -rf /")).toBeNull();
    expect(sanitizeCliOrigin('javascript:alert(1)')).toBeNull();
    expect(sanitizeCliOrigin('')).toBeNull();
  });

  it('resolves origin in priority order: SELFHOST_PUBLIC_URL -> FRONTEND_URL -> request host', () => {
    expect(
      resolveCliInstallOrigin(
        { protocol: 'http', get: () => 'localhost:4000' },
        { SELFHOST_PUBLIC_URL: 'https://self.example.test', FRONTEND_URL: 'https://fe.example.test' },
      ),
    ).toBe('https://self.example.test');

    expect(
      resolveCliInstallOrigin(
        { protocol: 'http', get: () => 'localhost:4000' },
        { FRONTEND_URL: 'https://fe.example.test,https://other.example.test' },
      ),
    ).toBe('https://fe.example.test');

    expect(
      resolveCliInstallOrigin(
        { protocol: 'https', get: (h) => (h === 'host' ? 'my.digby.local:8443' : undefined) },
        {},
      ),
    ).toBe('https://my.digby.local:8443');
  });

  it('validates npm package, repo URL, and repo ref safely against shell metacharacters', () => {
    expect(resolveCliInstallConfig({})).toEqual({
      npmPackage: null,
      repoUrl: DEFAULT_CLI_REPO_URL,
      repoRef: DEFAULT_CLI_REPO_REF,
    });

    expect(
      resolveCliInstallConfig({
        DIGBY_CLI_NPM_PACKAGE: '@digby/cli',
        DIGBY_CLI_REPO_URL: 'https://git.example.test/org/digby.git',
        DIGBY_CLI_REPO_REF: 'v1.2.0',
      }),
    ).toEqual({
      npmPackage: '@digby/cli',
      repoUrl: 'https://git.example.test/org/digby.git',
      repoRef: 'v1.2.0',
    });

    // Injection attempts fall back to safe defaults
    expect(
      resolveCliInstallConfig({
        DIGBY_CLI_NPM_PACKAGE: "@digby/cli; rm -rf /",
        DIGBY_CLI_REPO_URL: 'http://insecure.example.test/repo.git',
        DIGBY_CLI_REPO_REF: '--upload-pack=evil',
      }),
    ).toEqual({
      npmPackage: null,
      repoUrl: DEFAULT_CLI_REPO_URL,
      repoRef: DEFAULT_CLI_REPO_REF,
    });
  });

  it('renders npm install script when npmPackage is set, and source build script otherwise', () => {
    const npmScript = renderCliInstallScript({
      origin: 'https://digby.example.test',
      npmPackage: '@digby/cli',
      repoUrl: DEFAULT_CLI_REPO_URL,
      repoRef: DEFAULT_CLI_REPO_REF,
    });
    expect(npmScript).toContain('#!/bin/sh');
    expect(npmScript).toContain('set -eu');
    expect(npmScript).toContain("npm install -g '@digby/cli'");
    expect(npmScript).toContain("digby login --url 'https://digby.example.test'");

    const srcScript = renderCliInstallScript({
      origin: 'https://digby.example.test',
      npmPackage: null,
      repoUrl: DEFAULT_CLI_REPO_URL,
      repoRef: 'main',
    });
    expect(srcScript).toContain("REPO_URL='https://github.com/canada-quant/digby.git'");
    expect(srcScript).toContain('packages/digby-cli');
    expect(srcScript).toContain("digby login --url 'https://digby.example.test'");
  });

  it('serves script with text/x-shellscript, no-store, and nosniff headers', () => {
    const headers: Record<string, string> = {};
    let statusCode = 0;
    let body = '';
    const req: any = { protocol: 'https', get: (h: string) => (h === 'host' ? 'digby.example.test' : undefined) };
    const res: any = {
      setHeader: (k: string, v: string) => { headers[k] = v; },
      status: (c: number) => { statusCode = c; return res; },
      send: (s: string) => { body = s; return res; },
    };
    serveCliInstallScript(req, res);
    expect(statusCode).toBe(200);
    expect(headers['Content-Type']).toContain('text/x-shellscript');
    expect(headers['Cache-Control']).toBe('no-store');
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(body).toContain('#!/bin/sh');
  });
});
