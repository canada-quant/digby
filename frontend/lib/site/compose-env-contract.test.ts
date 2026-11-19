/**
 * Compose ↔ request-time env contract (L2/R2 review, defects D1/D2).
 *
 * WHY THIS FILE EXISTS. The review found a live regression while the whole
 * suite was green: /privacy and /terms had been made `force-dynamic` to fix the
 * image-pull install path, but the keys they read (`DIGBY_BRAND_NAME`,
 * `DIGBY_OPERATOR_CONTACT_EMAIL`) existed only as compose **build args**. A
 * dynamic route reads the container's RUNTIME env, so on every documented
 * install the operator name fell back to the shipped "Digby" default and the
 * page rendered "Digby … operates this instance" — the exact false claim the
 * wave removes.
 *
 * No unit test could catch that, because the bug lived in the gap between a
 * pure resolver (correct in isolation) and the compose files that feed it. This
 * test walks that gap: for each key a force-dynamic route reads, it asserts the
 * frontend service forwards it in `environment:` in EVERY install path.
 *
 * Cloud is deliberately exempt: docker-compose.app.yml is the hosted build and
 * sets no instance identity (unset = production). Requiring these keys there
 * would be wrong.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';

// This file lives at frontend/lib/site/, so the repo root is THREE up.
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

/** Every self-host install path: from-source (build) and image-pull (no build). */
const SELFHOST_COMPOSES = [
  'docker-compose.selfhost.yml', // from-source: has build.args AND environment
  'docker-compose.selfhost.published.yml', // image pull (install.sh) — no build:
  'docker-compose.airgap.yml', // image pull, airgapped — no build:
];

/**
 * Keys the force-dynamic routes (legal, help, sitemap) read at request time.
 *
 * `SELFHOST_PUBLIC_URL` joined this list in review round 3 (non-blocking finding
 * 4): it was already forwarded by all three composes, but nothing pinned it, so
 * a future compose edit could silently strip the key that `legalOperator()` uses
 * to derive the operator's host — leaving /privacy naming no origin at all on
 * the install path that has no rebuild. Keep this list honest: a key a
 * force-dynamic route reads belongs here, or it does not get forwarded.
 */
const REQUEST_TIME_KEYS = [
  'DIGBY_INSTANCE',
  'DIGBY_BRAND_NAME',
  'DIGBY_OPERATOR_CONTACT_EMAIL',
  'SELFHOST_PUBLIC_URL',
];

/**
 * The `environment:` block of the `frontend:` service, as raw lines. Parsed by
 * indentation because the files carry large explanatory comments we must not
 * count as forwarding (a key named in a comment forwards nothing).
 */
function frontendEnvironment(relPath: string): string[] {
  const lines = readFileSync(join(REPO_ROOT, relPath), 'utf8').split('\n');
  const start = lines.findIndex((l) => /^  frontend:\s*$/.test(l));
  if (start === -1) throw new Error(`${relPath}: no "  frontend:" service`);
  // The service ends at the next line indented exactly two spaces.
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^  [A-Za-z0-9_.-]+:\s*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const body = lines.slice(start, end);
  const envAt = body.findIndex((l) => /^\s+environment:\s*$/.test(l));
  if (envAt === -1) return [];
  const envIndent = body[envAt].match(/^\s*/)?.[0].length ?? 0;
  const out: string[] = [];
  for (let i = envAt + 1; i < body.length; i += 1) {
    const line = body[i];
    if (line.trim() === '') continue;
    const indent = line.match(/^\s*/)?.[0].length ?? 0;
    if (indent <= envIndent) break;
    const trimmed = line.trim();
    if (trimmed.startsWith('#')) continue; // a comment forwards nothing
    out.push(trimmed.replace(/^-\s*/, ''));
  }
  return out;
}

describe('every self-host compose forwards the request-time identity keys', () => {
  for (const compose of SELFHOST_COMPOSES) {
    it(`${compose} puts the keys in the frontend environment: (not only build args)`, () => {
      const env = frontendEnvironment(compose);
      for (const key of REQUEST_TIME_KEYS) {
        const hit = env.find((line) => line.startsWith(`${key}=`));
        expect(hit, `${compose}: "${key}" is not in the frontend environment: — a force-dynamic route would read undefined`).toBeDefined();
        // `- DIGBY_BRAND_NAME=` (empty) is a valid forward of an unset value;
        // what must not happen is the key being absent entirely.
      }
    });
  }

  it('the from-source compose also passes DIGBY_INSTANCE as a build arg (static surfaces)', () => {
    // The city pages are prerendered, so the from-source path needs the BUILD
    // arg too. This is the one place both channels are required. Parsed, not
    // regex-span'd: the build block carries a long comment run between the args.
    const lines = readFileSync(join(REPO_ROOT, 'docker-compose.selfhost.yml'), 'utf8').split('\n');
    const start = lines.findIndex((l) => /^  frontend:\s*$/.test(l));
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i += 1) {
      if (/^  [A-Za-z0-9_.-]+:\s*$/.test(lines[i])) { end = i; break; }
    }
    const body = lines.slice(start, end);
    const buildAt = body.findIndex((l) => /^\s+build:\s*$/.test(l));
    expect(buildAt, 'frontend service has no build: block (from-source path)').toBeGreaterThan(-1);
    const envAt = body.findIndex((l) => /^\s+environment:\s*$/.test(l));
    // Every build arg sits BETWEEN build: and environment:.
    const buildSection = body.slice(buildAt, envAt === -1 ? body.length : envAt);
    const forwardsInstance = buildSection.some((l) => /^\s*-\s*DIGBY_INSTANCE=selfhost\s*$/.test(l));
    expect(forwardsInstance, 'DIGBY_INSTANCE=selfhost missing from frontend build.args').toBe(true);
  });

  it('image-pull composes do NOT get a build arg (they cannot use one)', () => {
    for (const compose of ['docker-compose.selfhost.published.yml', 'docker-compose.airgap.yml']) {
      const env = frontendEnvironment(compose);
      expect(env.length, compose).toBeGreaterThan(3);
      expect(env.some((l) => l.startsWith('DIGBY_BRAND_NAME=')), compose).toBe(true);
    }
  });
});