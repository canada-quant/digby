#!/usr/bin/env node
/**
 * render-airgap-compose.mjs — emit the AIR-GAPPED compose file from the
 * published compose file + a digest lock (Enterprise Phase 3, todo e1578987).
 *
 * WHY THIS EXISTS
 *   `docker-compose.selfhost.published.yml` pins every Digby image by a
 *   FLOATING tag (`:${DIGBY_IMAGE_TAG:-latest}`). That resolves through a
 *   registry, so a stack defined that way CANNOT start on a network with no
 *   egress, and even where it starts it is not reproducible.
 *
 *   An air-gapped install must name an exact, already-loaded image and must be
 *   forbidden from asking a registry anything. This script does exactly that:
 *
 *     image: ghcr.io/x/digby-backend:latest
 *       -> # digest: ghcr.io/x/digby-backend@sha256:<64 hex>
 *          image: ghcr.io/x/digby-backend:1.0.4
 *          pull_policy: never
 *
 *   WHY A TAG AND NOT `repo@sha256:…` — THE OPTION A CORRECTION
 *   The original design pinned `repo@sha256:<hex>` and saved the bundle by the
 *   same digest ref. That combination CANNOT WORK, and gate run 42405267592
 *   measured it: `docker save repo@sha256:…` writes an archive with **no
 *   RepoTags**, so `docker load` restores only a bare image ID
 *   (`Loaded image ID: sha256:…`) and every `repo@sha256:…` reference then
 *   fails to resolve — 18 of 18 images "missing" while every byte had in fact
 *   loaded. `RepoDigests` is daemon-side registry metadata and is not part of
 *   the save format at all, so no save invocation can carry it across.
 *
 *   The tag is therefore the runnable reference (it is what save/load
 *   round-trips). Integrity is preserved elsewhere and is not weaker:
 *     * the digest is recorded per image in the emitted comment, in
 *       manifest.json, in SHA256SUMS, and in the lock;
 *     * the image's local content ID (`{{.Id}}`) is recorded in the lock and
 *       re-checked by load-images.sh on the customer's host, which is the only
 *       anchor that actually survives a load.
 *
 *   `pull_policy: never` remains the load-bearing half. It turns a missing
 *   image into an immediate, named failure ("image not found locally — run
 *   ./load-images.sh") instead of a registry call that hangs behind a firewall.
 *
 * WHY A LOCK FILE AND NOT "READ THE DIGESTS FROM THE IMAGES"
 *   The digests must be decided by the RELEASE (in CI, on the runner that built
 *   and published them), not by whatever happens to be in the customer's docker
 *   daemon. The lock is generated once per bundle by build-bundle.sh and
 *   committed to `deploy/airgap/manifest/<version>.json`, so the air-gap
 *   compose a customer runs is a reviewable derivative of a published release.
 *
 * WHY LINE-BASED AND NOT A YAML LIBRARY
 *   Same reason as render-published-compose.mjs: the published compose is
 *   machine-generated and its shape is pinned by a test, so a targeted
 *   transformation is exact and dependency-free. The customer side must not need
 *   a node_modules tree to inspect what it is about to run.
 *
 * USAGE
 *   node scripts/airgap/render-airgap-compose.mjs            # write the file
 *   node scripts/airgap/render-airgap-compose.mjs --check     # exit 1 on drift
 *   node scripts/airgap/render-airgap-compose.mjs --print     # stdout, writes nothing
 *   node scripts/airgap/render-airgap-compose.mjs --lock <f>  # explicit lock
 *
 * --print EXISTS FOR THE TEST HARNESS. Jest cannot import this ESM module (it
 * is not transformed), and the sibling generator's suite solves the same problem
 * by shelling out. --print lets each refusal leg run against a FIXTURE lock and
 * assert the exit code, without ever touching the committed file — a test that
 * wrote the real target to prove a bad lock is rejected would leave the tree
 * in the rejected state.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

export const SOURCE = path.join(REPO_ROOT, 'docker-compose.selfhost.published.yml');
export const TARGET = path.join(REPO_ROOT, 'docker-compose.airgap.yml');
export const DEFAULT_LOCK = path.join(REPO_ROOT, 'deploy', 'airgap', 'images.lock.json');

// A repository never carries a tag or digest of its own.
const REPOSITORY_RE = /^[a-z0-9][a-z0-9._\-/]*[a-z0-9]$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/**
 * Validate one lock entry and return {repository, tag, digest, id}.
 *
 * OPTION A (fold doc, gate run 42405267592): the lock is v2 and each entry is an
 * OBJECT, not a `repo@sha256:…` string. The rendered reference is `repo:tag`
 * because that is the only form `docker save`/`docker load` round-trips with a
 * usable name; the digest and the local content id are kept as integrity
 * anchors and re-verified on the customer host by load-images.sh.
 *
 * A v1 string entry is refused BY NAME rather than silently tolerated: a stale
 * string lock renders a tag-less bundle that cannot load, and the failure would
 * otherwise surface 15 minutes into a gate run.
 */
export function validateEntry(service, entry) {
  if (typeof entry === 'string') {
    throw new Error(
      `render-airgap-compose: lock entry for "${service}" is a v1 digest-ref string (${entry}).\n` +
      '  Option A requires the v2 object {repository, tag, digest, id} — rebuild the bundle.',
    );
  }
  if (!entry || typeof entry !== 'object') {
    throw new Error(`render-airgap-compose: lock entry for "${service}" is not an object`);
  }
  const { repository, tag, digest, id } = entry;
  if (!repository || !REPOSITORY_RE.test(repository) || repository.includes('@') || repository.includes(':')) {
    throw new Error(
      `render-airgap-compose: ${service}.repository is not a bare repository: ${repository}\n` +
      '  expected e.g. "ghcr.io/canada-quant/digby-backend" — no tag, no @sha256.',
    );
  }
  if (!tag || !TAG_RE.test(tag)) {
    throw new Error(
      `render-airgap-compose: ${service}.tag is missing or invalid: ${tag}\n` +
      '  The tag is the reference docker load restores; it must be a plain tag.',
    );
  }
  if (tag === 'latest') {
    throw new Error(
      `render-airgap-compose: ${service}.tag must not be "latest" — an air-gap bundle is a\n` +
      '  pinned release, and "latest" makes two bundles indistinguishable at a glance.',
    );
  }
  if (!digest || !DIGEST_RE.test(digest)) {
    throw new Error(
      `render-airgap-compose: ${service}.digest is not sha256:<64 hex>: ${digest}`,
    );
  }
  if (id !== undefined && !DIGEST_RE.test(id)) {
    throw new Error(`render-airgap-compose: ${service}.id is not sha256:<64 hex>: ${id}`);
  }
  return { repository, tag, digest, id };
}

/** Service name -> validated entry. Parsed from the lock as JSON. */
export function readLock(file) {
  if (!existsSync(file)) {
    throw new Error(`render-airgap-compose: lock not found: ${file}`);
  }
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const images = raw.images ?? raw;
  if (typeof images !== 'object' || Array.isArray(images)) {
    throw new Error('render-airgap-compose: lock must be an object of service -> entry');
  }
  return images;
}

/**
 * Rewrite the published compose into digest-pinned form.
 *
 * Every `image:` line inside a service block is replaced from the lock, keyed by
 * the SERVICE whose block the line sits in (read from the last `^  name:` seen).
 * Keying by service and not by the image string is deliberate: backend, relay and
 * worker share one image, and migrate uses the `-build` tag, so an image-string
 * map would silently collapse them.
 */
export function render(sourceText, lock) {
  const lines = sourceText.split('\n');
  const out = [];
  const used = new Set();
  let service = null;
  let inServices = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (/^services:\s*$/.test(line)) { inServices = true; out.push(line); continue; }
    // Leaving the services block (top-level key) ends service tracking.
    if (inServices && /^[a-zA-Z_]/.test(line) && !/^services:/.test(line)) inServices = false;

    const svcMatch = inServices ? line.match(/^ {2}([a-z][a-z0-9_-]*):\s*$/) : null;
    if (svcMatch) { service = svcMatch[1]; out.push(line); continue; }

    const imgMatch = inServices ? line.match(/^( {4})image:\s*(\S+)\s*$/) : null;
    if (imgMatch) {
      if (!service) throw new Error(`render-airgap-compose: image before any service at line ${i + 1}`);
      const raw = lock[service];
      if (!raw) {
        throw new Error(
          `render-airgap-compose: no lock entry for service "${service}" (line ${i + 1}). ` +
          'Every service with an image: must be pinned, or the bundle is incomplete.',
        );
      }
      const { repository, tag, digest } = validateEntry(service, raw);
      used.add(service);
      // OPTION A: the RENDERED ref is repo:tag. It is the only form docker load
      // restores as a named image. Integrity is not lost — the digest rides
      // along as a comment AND lives in manifest.json/SHA256SUMS, and
      // load-images.sh re-verifies the loaded image's content id on the host.
      out.push(`${imgMatch[1]}# digest: ${repository}@${digest}`);
      out.push(`${imgMatch[1]}image: ${repository}:${tag}`);
      out.push(`${imgMatch[1]}pull_policy: never`);
      continue;
    }

    out.push(line);
  }

  const unused = Object.keys(lock).filter((k) => !used.has(k));
  if (unused.length) {
    throw new Error(
      `render-airgap-compose: lock names service(s) with no image: in the compose — ${unused.join(', ')}.\n` +
      '  A stale lock entry means the bundle carries an image nothing runs.',
    );
  }
  return `${out.join('\n')}`;
}

function main() {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const print = args.includes('--print');
  const lockIdx = args.indexOf('--lock');
  const lockFile = lockIdx >= 0 ? args[lockIdx + 1] : DEFAULT_LOCK;
  if (lockIdx >= 0 && !lockFile) {
    console.error('render-airgap-compose: --lock needs a path');
    process.exit(2);
  }

  // --print reads the SOURCE compose from env when given, so the test can point
  // it at a fixture without a temp write landing in the repo.
  const sourceFile = process.env.AIRGAP_SOURCE || SOURCE;

  let rendered;
  try {
    rendered = render(readFileSync(sourceFile, 'utf8'), readLock(lockFile));
  } catch (err) {
    console.error(String(err.message ?? err));
    process.exit(2);
  }

  if (print) {
    process.stdout.write(rendered);
    return;
  }

  if (check) {
    const current = existsSync(TARGET) ? readFileSync(TARGET, 'utf8') : '';
    if (current !== rendered) {
      console.error(
        'render-airgap-compose: DRIFT — docker-compose.airgap.yml does not match a fresh render.\n' +
        '  Run `node scripts/airgap/render-airgap-compose.mjs` and commit the result.',
      );
      process.exit(1);
    }
    console.log('render-airgap-compose: no drift');
    return;
  }

  writeFileSync(TARGET, rendered);
  const n = (rendered.match(/^\s+image:/gm) ?? []).length;
  console.log(`render-airgap-compose: wrote ${path.relative(REPO_ROOT, TARGET)} (${n} images, tag-addressed, pull_policy: never)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}